use crate::common::{CompiledTest, FeatureCombination, TestInstance};
use camino::Utf8Path;
use test_r::{test, test_dep};
use wasm_rquickjs::{EmbeddingMode, JsModuleSpec};
use wasmtime::component::Val;

async fn invoke(instance: &mut TestInstance, name: &str) -> anyhow::Result<Option<Val>> {
    instance
        .invoke_and_capture_output_with_stderr(None, name, &[])
        .await
        .0
}

#[test_dep(tagged_as = "engine_gc", scope = Cloneable)]
async fn compiled_engine_gc() -> CompiledTest {
    let path = Utf8Path::new("examples/runtime/engine-gc");
    CompiledTest::new_with_features_and_additional_modules(
        path,
        true,
        FeatureCombination::InternalTestExecution,
        &[JsModuleSpec {
            name: "engine-extra".to_string(),
            mode: EmbeddingMode::EmbedFile(path.join("src/engine-extra.js")),
            lazy: false,
        }],
    )
    .await
    .expect("Failed to compile engine GC regressions")
}

#[test]
async fn engine_regexp_sets(
    #[tagged_as("engine_gc")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let mut instance = TestInstance::new(compiled.wasm_path()).await?;
    assert_eq!(
        invoke(&mut instance, "regexp-sets").await?,
        Some(Val::Bool(true))
    );
    Ok(())
}

#[test]
async fn engine_embedded_attributes(
    #[tagged_as("engine_gc")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let mut instance = TestInstance::new(compiled.wasm_path()).await?;
    assert_eq!(
        invoke(&mut instance, "embedded-attributes").await?,
        Some(Val::Bool(true))
    );
    Ok(())
}

#[test]
async fn engine_registered_json_attributes(
    #[tagged_as("engine_gc")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let mut instance = TestInstance::new(compiled.wasm_path()).await?;
    assert_eq!(
        invoke(&mut instance, "registered-json-attributes").await?,
        Some(Val::Bool(true))
    );
    Ok(())
}

#[test]
async fn engine_gc_failed_imports_release_tokens(
    #[tagged_as("engine_gc")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let mut instance = TestInstance::new(compiled.wasm_path()).await?;
    assert_eq!(
        invoke(&mut instance, "failed-imports").await?,
        Some(Val::Bool(true))
    );
    Ok(())
}

#[test]
async fn engine_gc_shared_body_errors(
    #[tagged_as("engine_gc")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let mut instance = TestInstance::new(compiled.wasm_path()).await?;
    assert_eq!(
        invoke(&mut instance, "shared-body-errors").await?,
        Some(Val::Bool(true))
    );
    Ok(())
}

#[test]
async fn engine_gc_typed_buffers(
    #[tagged_as("engine_gc")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let mut instance = TestInstance::new(compiled.wasm_path()).await?;
    assert_eq!(
        invoke(&mut instance, "typed-buffers").await?,
        Some(Val::Bool(true))
    );
    Ok(())
}

#[test]
async fn engine_gc_zeroes_freed_large_buffers(
    #[tagged_as("engine_gc")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    const MIB: usize = 1024 * 1024;
    // The middle half of the buffer: away from the allocator metadata at the start of the freed
    // block, and from small blocks that the allocator may carve from it.
    const INTERIOR: std::ops::Range<usize> = MIB / 4..3 * MIB / 4;
    let pattern = |i: usize| (i * 167 + 13) as u8;

    let mut instance = TestInstance::new_with_host_memories(compiled.wasm_path()).await?;
    let Some(Val::U32(address)) = invoke(&mut instance, "allocate-large-buffer").await? else {
        anyhow::bail!("expected the buffer address");
    };
    let interior = address as usize + INTERIOR.start;
    let filled = instance.read_guest_memory(interior, INTERIOR.len());
    assert!(
        filled
            .iter()
            .zip(INTERIOR)
            .all(|(byte, i)| *byte == pattern(i)),
        "the host must see the buffer's pattern at its address"
    );

    assert_eq!(invoke(&mut instance, "release-large-buffer").await?, None);
    let freed = instance.read_guest_memory(interior, INTERIOR.len());
    assert!(
        freed.iter().all(|byte| *byte == 0),
        "the freed buffer's interior pages must be zero, found {} nonzero bytes",
        freed.iter().filter(|byte| **byte != 0).count()
    );
    Ok(())
}

#[test]
async fn engine_gc_zeroes_blocks_freed_by_resizing(
    #[tagged_as("engine_gc")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    const MIB: usize = 1024 * 1024;
    // Away from the allocator metadata at the start of a freed block, and from small blocks that
    // the allocator may carve from it.
    const MARGIN: usize = 64 * 1024;
    // A shrink frees the released tail as a block of its own, so the allocator writes the header
    // of that block right after the shrunk buffer.
    const TAIL_HEADER: usize = 64;
    let pattern = |i: usize| (i * 167 + 13) as u8;

    let mut instance = TestInstance::new_with_host_memories(compiled.wasm_path()).await?;
    let Some(Val::U32(mut address)) = invoke(&mut instance, "allocate-resizable-buffer").await?
    else {
        anyhow::bail!("expected the buffer address");
    };
    let mut length = MIB;
    for new_length in [3 * MIB, MIB / 2] {
        let (old_address, old_length) = (address as usize, length);
        let Some(Val::U32(new_address)) = instance
            .invoke(
                None,
                "resize-resizable-buffer",
                &[Val::U32(new_length as u32)],
            )
            .await?
        else {
            anyhow::bail!("expected the resized buffer address");
        };
        let new_range = new_address as usize..new_address as usize + new_length;
        let tail_header = new_range.end..new_range.end + TAIL_HEADER;
        if new_length < old_length {
            assert_eq!(
                new_address as usize, old_address,
                "shrinking {old_length} to {new_length} bytes keeps the block in place, so it needs no second block"
            );
        }

        // The bytes of the old block that the new block does not cover must be zero.
        let window = old_address + MARGIN..old_address + old_length - MARGIN;
        let old_bytes = instance.read_guest_memory(window.start, window.len());
        let stale = window
            .zip(old_bytes)
            .filter(|(at, byte)| !new_range.contains(at) && !tail_header.contains(at) && *byte != 0)
            .count();
        assert_eq!(
            stale, 0,
            "resizing {old_length} to {new_length} bytes left stale bytes in the old block"
        );

        let kept = old_length.min(new_length);
        let new_bytes = instance.read_guest_memory(new_range.start, kept);
        assert!(
            new_bytes
                .iter()
                .enumerate()
                .all(|(i, byte)| *byte == pattern(i)),
            "resizing {old_length} to {new_length} bytes must keep the data"
        );
        (address, length) = (new_address, new_length);
    }
    Ok(())
}

/// A shrink gives the released tail back to the allocator. Linear memory cannot grow after the
/// buffer reached 4 MiB, so growing it again to 2 MiB after a shrink to 1 MiB fits only in the
/// released tail.
#[test]
async fn engine_gc_reuses_the_tail_that_shrinking_releases(
    #[tagged_as("engine_gc")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    const MIB: u32 = 1024 * 1024;
    let pattern = |i: usize| (i * 167 + 13) as u8;

    let mut instance = TestInstance::new_with_host_memories(compiled.wasm_path()).await?;
    invoke(&mut instance, "allocate-resizable-buffer").await?;
    let resize = async |instance: &mut TestInstance, length: u32| {
        instance
            .invoke(None, "resize-resizable-buffer", &[Val::U32(length)])
            .await
    };
    resize(&mut instance, 4 * MIB).await?;
    instance.set_linear_memory_limit(instance.guest_memory_size());

    resize(&mut instance, MIB).await?;
    let Some(Val::U32(address)) = resize(&mut instance, 2 * MIB)
        .await
        .map_err(|error| error.context("growing the buffer into the released tail"))?
    else {
        anyhow::bail!("expected the resized buffer address");
    };

    let kept = instance.read_guest_memory(address as usize, MIB as usize);
    assert!(
        kept.iter().enumerate().all(|(i, byte)| *byte == pattern(i)),
        "shrinking and growing the buffer must keep its first MiB"
    );
    Ok(())
}

#[test]
async fn engine_gc_resize_beyond_address_space_fails_cleanly(
    #[tagged_as("engine_gc")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    // A small block reaches only the QuickJS allocator's size check; a large block also reaches
    // the check of the global allocator's large-block realloc.
    for initial in [1024, 64 * 1024] {
        let mut instance = TestInstance::new(compiled.wasm_path()).await?;
        assert_eq!(
            instance
                .invoke(None, "resize-beyond-address-space", &[Val::U32(initial)])
                .await?,
            Some(Val::Bool(true)),
            "initial size {initial}"
        );
    }
    Ok(())
}

#[test]
async fn engine_gc_accounting(
    #[tagged_as("engine_gc")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let mut instance = TestInstance::new(compiled.wasm_path()).await?;
    invoke(&mut instance, "accounting").await?;
    Ok(())
}

#[test]
async fn engine_gc_cycles_reuse_memory(
    #[tagged_as("engine_gc")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let mut instance = TestInstance::new_with_memory_tracking(compiled.wasm_path()).await?;
    for iteration in 0..2 {
        let start = instance.linear_memory_high_water_bytes();
        let result = invoke(&mut instance, "cycle-stress").await?;
        let Some(Val::String(report)) = result else {
            anyhow::bail!("expected memory report");
        };
        println!("iteration {iteration}: {report}");
        // The first invocation includes warmup; the second must reuse capacity.
        if iteration == 1 {
            assert!(
                instance
                    .linear_memory_high_water_bytes()
                    .saturating_sub(start)
                    <= 32 * 1024 * 1024
            );
        }
    }
    Ok(())
}

#[test]
async fn engine_gc_async_roots(
    #[tagged_as("engine_gc")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let mut instance = TestInstance::new(compiled.wasm_path()).await?;
    assert_eq!(
        invoke(&mut instance, "async-roots").await?,
        Some(Val::Bool(true))
    );
    Ok(())
}

#[test]
async fn engine_gc_owned_runtimes(
    #[tagged_as("engine_gc")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let mut instance = TestInstance::new(compiled.wasm_path()).await?;
    assert_eq!(
        invoke(&mut instance, "owned-runtimes").await?,
        Some(Val::Bool(true))
    );
    Ok(())
}

#[test]
#[ignore = "manual diagnostic for pre-existing strong JS registry retention"]
async fn engine_gc_registry_retention_control(
    #[tagged_as("engine_gc")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let mut instance = TestInstance::new(compiled.wasm_path()).await?;
    let Some(Val::String(report)) = invoke(&mut instance, "registry-retention").await? else {
        anyhow::bail!("expected registry memory report");
    };
    println!("registry retention control: {report}");
    Ok(())
}

#[test]
async fn engine_gc_large_retained_heap(
    #[tagged_as("engine_gc")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let mut instance = TestInstance::new(compiled.wasm_path()).await?;
    let start = std::time::Instant::now();
    let report = invoke(&mut instance, "retained-heap").await?;
    println!("large retained heap ({:?}): {report:?}", start.elapsed());
    Ok(())
}
