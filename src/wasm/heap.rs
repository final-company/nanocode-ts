use std::{
    alloc::{GlobalAlloc, Layout, System},
    cell::RefCell,
    sync::atomic::{AtomicUsize, Ordering},
};

struct CountedAllocator;

const LARGE_BYTES_MIN: usize = 262_144;
const LARGE_SLOTS: usize = 512;
const CLASSES: usize = 32;

static HEAP_LIVE: AtomicUsize = AtomicUsize::new(0);
static HEAP_PEAK: AtomicUsize = AtomicUsize::new(0);

static CLASS_LIVE: [AtomicUsize; CLASSES] = [const { AtomicUsize::new(0) }; CLASSES];

thread_local! {
    static CLASS_AT_PEAK: RefCell<[usize; CLASSES]> = const { RefCell::new([0; CLASSES]) };
    static LARGE: RefCell<[(usize, usize); LARGE_SLOTS]> = const { RefCell::new([(0, 0); LARGE_SLOTS]) };
    static LARGE_AT_PEAK: RefCell<[usize; LARGE_SLOTS]> = const { RefCell::new([0; LARGE_SLOTS]) };
}

fn large_added(pointer: usize, bytes: usize) {
    if bytes < LARGE_BYTES_MIN {
        return;
    }
    LARGE.with(|large| {
        if let Ok(mut large) = large.try_borrow_mut()
            && let Some(slot) = large.iter_mut().find(|slot| slot.0 == 0)
        {
            *slot = (pointer, bytes);
        }
    });
}

fn large_removed(pointer: usize) {
    LARGE.with(|large| {
        if let Ok(mut large) = large.try_borrow_mut()
            && let Some(slot) = large.iter_mut().find(|slot| slot.0 == pointer)
        {
            *slot = (0, 0);
        }
    });
}

fn class(bytes: usize) -> usize {
    (usize::BITS - bytes.leading_zeros()).min(CLASSES as u32 - 1) as usize
}

fn class_grew(bytes: usize) {
    CLASS_LIVE[class(bytes)].fetch_add(bytes, Ordering::Relaxed);
}

fn class_shrank(bytes: usize) {
    CLASS_LIVE[class(bytes)].fetch_sub(bytes, Ordering::Relaxed);
}

fn peak_reached() {
    CLASS_AT_PEAK.with(|at_peak| {
        if let Ok(mut at_peak) = at_peak.try_borrow_mut() {
            for (index, live) in CLASS_LIVE.iter().enumerate() {
                at_peak[index] = live.load(Ordering::Relaxed);
            }
        }
    });
    LARGE.with(|large| {
        LARGE_AT_PEAK.with(|at_peak| {
            if let (Ok(large), Ok(mut at_peak)) = (large.try_borrow(), at_peak.try_borrow_mut()) {
                for (index, slot) in large.iter().enumerate() {
                    at_peak[index] = slot.1;
                }
            }
        });
    });
}

fn heap_grew(bytes: usize) {
    let live = HEAP_LIVE.fetch_add(bytes, Ordering::Relaxed) + bytes;
    let previous = HEAP_PEAK.fetch_max(live, Ordering::Relaxed);
    if live > previous {
        peak_reached();
    }
}

fn heap_shrank(bytes: usize) {
    HEAP_LIVE.fetch_sub(bytes, Ordering::Relaxed);
}

unsafe impl GlobalAlloc for CountedAllocator {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let pointer = unsafe { System.alloc(layout) };
        if !pointer.is_null() {
            large_added(pointer as usize, layout.size());
            class_grew(layout.size());
            heap_grew(layout.size());
        }
        pointer
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        let pointer = unsafe { System.alloc_zeroed(layout) };
        if !pointer.is_null() {
            large_added(pointer as usize, layout.size());
            class_grew(layout.size());
            heap_grew(layout.size());
        }
        pointer
    }

    unsafe fn dealloc(&self, pointer: *mut u8, layout: Layout) {
        if layout.size() >= LARGE_BYTES_MIN {
            large_removed(pointer as usize);
        }
        unsafe { System.dealloc(pointer, layout) };
        class_shrank(layout.size());
        heap_shrank(layout.size());
    }

    unsafe fn realloc(&self, pointer: *mut u8, layout: Layout, bytes: usize) -> *mut u8 {
        let moved = unsafe { System.realloc(pointer, layout, bytes) };
        if !moved.is_null() {
            if layout.size() >= LARGE_BYTES_MIN {
                large_removed(pointer as usize);
            }
            large_added(moved as usize, bytes);
            class_shrank(layout.size());
            class_grew(bytes);
            if bytes >= layout.size() {
                heap_grew(bytes - layout.size());
            } else {
                heap_shrank(layout.size() - bytes);
            }
        }
        moved
    }
}

#[global_allocator]
static ALLOCATOR: CountedAllocator = CountedAllocator;

#[unsafe(no_mangle)]
pub extern "C" fn heap_live() -> f64 {
    HEAP_LIVE.load(Ordering::Relaxed) as f64
}

#[unsafe(no_mangle)]
pub extern "C" fn heap_peak() -> f64 {
    HEAP_PEAK.load(Ordering::Relaxed) as f64
}

#[unsafe(no_mangle)]
pub extern "C" fn heap_reset_peak() {
    HEAP_PEAK.store(HEAP_LIVE.load(Ordering::Relaxed), Ordering::Relaxed);
    peak_reached();
}

#[unsafe(no_mangle)]
pub extern "C" fn heap_large_at_peak(index: u32) -> f64 {
    LARGE_AT_PEAK.with(|at_peak| at_peak.borrow().get(index as usize).copied().unwrap_or(0)) as f64
}

#[unsafe(no_mangle)]
pub extern "C" fn heap_large_live(index: u32) -> f64 {
    LARGE.with(|large| large.borrow().get(index as usize).map_or(0, |slot| slot.1)) as f64
}

#[unsafe(no_mangle)]
pub extern "C" fn heap_class_at_peak(index: u32) -> f64 {
    CLASS_AT_PEAK.with(|at_peak| at_peak.borrow().get(index as usize).copied().unwrap_or(0)) as f64
}

#[unsafe(no_mangle)]
pub extern "C" fn heap_class_live(index: u32) -> f64 {
    CLASS_LIVE
        .get(index as usize)
        .map_or(0, |live| live.load(Ordering::Relaxed)) as f64
}

#[unsafe(no_mangle)]
pub extern "C" fn budget_used() -> f64 {
    super::MEMORY_BUDGET
        .with_borrow(|budget| budget.as_ref().map_or(0, |budget| budget.used_bytes())) as f64
}

#[unsafe(no_mangle)]
pub extern "C" fn budget_peak() -> f64 {
    super::MEMORY_BUDGET
        .with_borrow(|budget| budget.as_ref().map_or(0, |budget| budget.peak_bytes())) as f64
}

#[unsafe(no_mangle)]
pub extern "C" fn budget_reset_peak() {
    super::MEMORY_BUDGET.with_borrow(|budget| {
        if let Some(budget) = budget.as_ref() {
            budget.reset_peak();
        }
    });
}
