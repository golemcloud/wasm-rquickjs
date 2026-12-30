//! The component's global allocator. It zeroes large blocks before it frees them.
//!
//! Linear memory never shrinks, so a freed block keeps its old bytes until the allocator reuses
//! it. A host that captures the memory of an idle component then stores those stale bytes. After
//! zeroing, the pages of a large freed block are zero, apart from the free-list metadata that the
//! system allocator writes at the start of the block. QuickJS allocates through this allocator too,
//! through [`QuickJsAllocator`].

use rquickjs::allocator::{Allocator, RustAllocator};
use std::alloc::{GlobalAlloc, Layout, System};

/// Blocks of this size or larger are zeroed before they are freed. Smaller blocks are freed as
/// they are, because they are frequent and zeroing every small free costs more than it saves. A
/// freed block under this size can still leave whole 4 KiB pages dirty with stale bytes.
const ZERO_ON_FREE_MIN_SIZE: usize = 64 * 1024;

/// The largest alignment for which the system realloc of the Rust standard library calls the
/// realloc of wasi-libc, when the new size is at least the alignment. Otherwise it moves the block
/// through a second block, so such a block shrinks like a growing block.
const SYSTEM_REALLOC_ALIGN: usize = 8;

struct ZeroLargeFrees;

#[global_allocator]
static ALLOCATOR: ZeroLargeFrees = ZeroLargeFrees;

unsafe impl GlobalAlloc for ZeroLargeFrees {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        unsafe { System.alloc(layout) }
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        unsafe { System.alloc_zeroed(layout) }
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        if layout.size() >= ZERO_ON_FREE_MIN_SIZE {
            unsafe { ptr.write_bytes(0, layout.size()) };
            // The block is freed next, so the compiler could otherwise drop the stores as dead.
            std::hint::black_box(ptr);
        }
        unsafe { System.dealloc(ptr, layout) }
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        if layout.size() < ZERO_ON_FREE_MIN_SIZE {
            return unsafe { System.realloc(ptr, layout, new_size) };
        }
        if new_size <= layout.size()
            && layout.align() <= SYSTEM_REALLOC_ALIGN
            && layout.align() <= new_size
        {
            // The released tail is zeroed, then the system realloc shrinks the block. The
            // allocator of wasi-libc, dlmalloc, shrinks a block in place: it splits the chunk and
            // frees the tail, so the tail is free for reuse and the block keeps the layout of
            // `new_size`. It maps no chunks, so a shrink needs no second block and cannot fail,
            // and the zeroed tail never belongs to a block that the caller still holds.
            unsafe { ptr.add(new_size).write_bytes(0, layout.size() - new_size) };
            std::hint::black_box(ptr);
            return unsafe { System.realloc(ptr, layout, new_size) };
        }
        // The system realloc frees a block that it moves without zeroing the freed bytes, so a
        // large block grows, or shrinks with a large alignment, through `dealloc`.
        let Ok(new_layout) = Layout::from_size_align(new_size, layout.align()) else {
            return std::ptr::null_mut();
        };
        let new_ptr = unsafe { self.alloc(new_layout) };
        if !new_ptr.is_null() {
            unsafe {
                std::ptr::copy_nonoverlapping(ptr, new_ptr, layout.size().min(new_size));
                self.dealloc(ptr, layout);
            }
        }
        new_ptr
    }
}

/// The QuickJS runtime's allocator: rquickjs's `RustAllocator` over the global allocator, with the
/// requested sizes checked first.
///
/// `RustAllocator` adds its header to the requested size and builds the `Layout` without a check.
/// A size near `isize::MAX`, such as a resizable `ArrayBuffer` grown to `INT32_MAX` bytes on
/// wasm32, then breaks the `Layout` contract before anything is allocated. This allocator returns
/// null for such a size instead, and QuickJS reports it as out of memory.
pub(crate) struct QuickJsAllocator;

/// An upper bound of the header and the rounding that `RustAllocator` adds to a requested size.
const RUST_ALLOCATOR_OVERHEAD: usize = 2 * align_of::<u64>();

fn fits_rust_allocator(size: usize) -> bool {
    size.checked_add(RUST_ALLOCATOR_OVERHEAD)
        .is_some_and(|size| Layout::from_size_align(size, align_of::<u64>()).is_ok())
}

unsafe impl Allocator for QuickJsAllocator {
    fn alloc(&mut self, size: usize) -> *mut u8 {
        if !fits_rust_allocator(size) {
            return std::ptr::null_mut();
        }
        RustAllocator.alloc(size)
    }

    fn calloc(&mut self, count: usize, size: usize) -> *mut u8 {
        if !count.checked_mul(size).is_some_and(fits_rust_allocator) {
            return std::ptr::null_mut();
        }
        RustAllocator.calloc(count, size)
    }

    unsafe fn dealloc(&mut self, ptr: *mut u8) {
        unsafe { RustAllocator.dealloc(ptr) }
    }

    unsafe fn realloc(&mut self, ptr: *mut u8, new_size: usize) -> *mut u8 {
        if !fits_rust_allocator(new_size) {
            return std::ptr::null_mut();
        }
        unsafe { RustAllocator.realloc(ptr, new_size) }
    }

    unsafe fn usable_size(ptr: *mut u8) -> usize {
        unsafe { RustAllocator::usable_size(ptr) }
    }
}
