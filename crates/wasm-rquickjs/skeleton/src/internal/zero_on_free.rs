//! The component's global allocator. It zeroes large blocks before it frees them.
//!
//! Linear memory never shrinks, so a freed block keeps its old bytes until the allocator reuses
//! it. A host that captures the memory of an idle component then stores those stale bytes. After
//! zeroing, the pages of a large freed block are zero, apart from the free-list metadata that the
//! system allocator writes at the start of the block. QuickJS allocates through this allocator too,
//! because the runtime uses `RustAllocator`.

use std::alloc::{GlobalAlloc, Layout, System};

/// Blocks of this size or larger are zeroed before they are freed. Smaller blocks are freed as
/// they are: they are frequent, and each one covers at most a part of a page.
const ZERO_ON_FREE_MIN_SIZE: usize = 64 * 1024;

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
        // The system realloc frees a block that it moves or shrinks without zeroing the freed
        // bytes, so a large block always moves through `dealloc`.
        let new_layout = unsafe { Layout::from_size_align_unchecked(new_size, layout.align()) };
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
