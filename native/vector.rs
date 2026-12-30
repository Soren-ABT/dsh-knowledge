//! Optional Node-API dot products. The caller owns every buffer. No JS
//! callbacks, persistent state or borrowed pointers survive a batch.
#![cfg_attr(windows, no_std)]
use core::arch::x86_64::*;
use core::ffi::c_void;
use core::mem::MaybeUninit;
use core::ptr::null_mut;
use core::sync::atomic::{AtomicUsize, Ordering};

type Handle = *mut c_void;
type Status = i32;
const FLOAT32: i32 = 7;
const FLOAT64: i32 = 8;
const MAX_PAGES: usize = 64;
const MAX_ROWS: usize = 128;
const MAX_DIMENSIONS: usize = 8192;

// Node-API v1. The Windows build uses the running node.exe import table
// directly so no download of headers, node.lib, CRT or C++ toolchain is needed.
#[cfg_attr(
    windows,
    link(name = "node.exe", kind = "raw-dylib", modifiers = "+verbatim")
)]
extern "C" {
    fn napi_create_function(
        env: Handle,
        name: *const u8,
        len: usize,
        cb: unsafe extern "C" fn(Handle, Handle) -> Handle,
        data: Handle,
        out: *mut Handle,
    ) -> Status;
    fn napi_get_cb_info(
        env: Handle,
        info: Handle,
        argc: *mut usize,
        argv: *mut Handle,
        this: Handle,
        data: Handle,
    ) -> Status;
    fn napi_get_typedarray_info(
        env: Handle,
        arr: Handle,
        kind: *mut i32,
        length: *mut usize,
        data: *mut Handle,
        buf: *mut Handle,
        offset: Handle,
    ) -> Status;
    fn napi_create_uint32(env: Handle, value: u32, out: *mut Handle) -> Status;
    fn napi_get_value_double(env: Handle, arg: Handle, out: *mut f64) -> Status;
    fn napi_set_named_property(env: Handle, obj: Handle, key: *const u8, value: Handle) -> Status;
    fn napi_is_arraybuffer(env: Handle, buf: Handle, ok: *mut bool) -> Status;
}

unsafe fn array(env: Handle, arg: Handle, expected: i32) -> (Handle, usize) {
    let (mut kind, mut len, mut data, mut buf, mut ok) = (0, 0, null_mut(), null_mut(), false);
    let alignment = if expected == FLOAT64 { 8 } else { 4 };
    // Reject detached buffers and shared backing stores: no other thread
    // may resize or mutate the input memory while native code is reading.
    if napi_get_typedarray_info(
        env,
        arg,
        &mut kind,
        &mut len,
        &mut data,
        &mut buf,
        null_mut(),
    ) != 0
        || kind != expected
        || len == 0
        || data.is_null()
        || (data as usize) % alignment != 0
        || napi_is_arraybuffer(env, buf, &mut ok) != 0
        || !ok
    {
        return (null_mut(), 0);
    }
    (data, len)
}

// Accumulate 16 rows independently. Each lane does the same series of
// binary64 additions as JS. Never contract to FMA or reduce across dimensions.
#[target_feature(enable = "avx")]
unsafe fn compute(mut m: *const f32, q: *const f32, mut out: *mut f64, d: usize, n: usize) {
    if d == 0 {
        return;
    }
    for _ in 0..n / 16 {
        let mut s0 = _mm256_setzero_pd();
        let mut s1 = s0;
        let mut s2 = s0;
        let mut s3 = s0;
        for i in 0..d {
            let v = _mm256_set1_pd(*q.add(i) as f64);
            s0 = _mm256_add_pd(s0, _mm256_mul_pd(v, _mm256_cvtps_pd(_mm_loadu_ps(m))));
            s1 = _mm256_add_pd(
                s1,
                _mm256_mul_pd(v, _mm256_cvtps_pd(_mm_loadu_ps(m.add(4)))),
            );
            s2 = _mm256_add_pd(
                s2,
                _mm256_mul_pd(v, _mm256_cvtps_pd(_mm_loadu_ps(m.add(8)))),
            );
            s3 = _mm256_add_pd(
                s3,
                _mm256_mul_pd(v, _mm256_cvtps_pd(_mm_loadu_ps(m.add(12)))),
            );
            m = m.add(16);
        }
        _mm256_storeu_pd(out, s0);
        _mm256_storeu_pd(out.add(4), s1);
        _mm256_storeu_pd(out.add(8), s2);
        _mm256_storeu_pd(out.add(12), s3);
        out = out.add(16);
    }
}

// Each page has n*d upper words, n*d lower words and n binary64 norms.
// Skip a tile only when all 16 estimates fall strictly below a lower
// threshold. Every other tile uses all 32 original bits in dimension order.
#[target_feature(enable = "avx2")]
unsafe fn screen(
    m: *const f32,
    q: *const f32,
    mut out: *mut f64,
    d: usize,
    n: usize,
    threshold: f64,
) {
    if d == 0 {
        return;
    }
    let mut high = m.cast::<u16>();
    let mut low = high.add(n * d);
    let mut norms = low.add(n * d).cast::<f64>();
    for _ in 0..n / 16 {
        let mut skip = false;
        if threshold > 0.0 {
            let mut s0 = _mm256_setzero_ps();
            let mut s1 = s0;
            for i in 0..d {
                let v = _mm256_set1_ps(*q.add(i));
                let h = high.add(16 * i);
                let t0 = _mm256_castsi256_ps(_mm256_slli_epi32(
                    _mm256_cvtepu16_epi32(_mm_loadu_si128(h.cast())),
                    16,
                ));
                let t1 = _mm256_castsi256_ps(_mm256_slli_epi32(
                    _mm256_cvtepu16_epi32(_mm_loadu_si128(h.add(8).cast())),
                    16,
                ));
                s0 = _mm256_add_ps(s0, _mm256_mul_ps(v, t0));
                s1 = _mm256_add_ps(s1, _mm256_mul_ps(v, t1));
            }
            let mut sums = [0.0f32; 16];
            _mm256_storeu_ps(sums.as_mut_ptr(), s0);
            _mm256_storeu_ps(sums.as_mut_ptr().add(8), s1);
            skip = sums.iter().enumerate().all(|(i, &s)| {
                let norm = norms.add(i).read_unaligned();
                norm >= 0.1 && norm <= 10.0 && (s as f64) < threshold * norm
            });
        }
        if skip {
            for i in 0..16 {
                *out.add(i) = 0.0;
            }
        } else {
            let mut sums = [_mm256_setzero_pd(); 4];
            for i in 0..d {
                let v = _mm256_set1_pd(*q.add(i) as f64);
                let hi = _mm256_loadu_si256(high.add(16 * i).cast());
                let lo = _mm256_loadu_si256(low.add(16 * i).cast());
                let p0 = _mm256_unpacklo_epi16(lo, hi);
                let p1 = _mm256_unpackhi_epi16(lo, hi);
                // low/high are ordered 0..4,8..12 and 4..8,12..16
                let values = [
                    _mm256_castsi256_si128(p0),
                    _mm256_castsi256_si128(p1),
                    _mm256_extracti128_si256(p0, 1),
                    _mm256_extracti128_si256(p1, 1),
                ];
                for j in 0..4 {
                    let value = _mm256_cvtps_pd(_mm_castsi128_ps(values[j]));
                    sums[j] = _mm256_add_pd(sums[j], _mm256_mul_pd(value, v));
                }
            }
            for j in 0..4 {
                _mm256_storeu_pd(out.add(4 * j), sums[j]);
            }
        }
        norms = norms.add(16);
        high = high.add(16 * d);
        low = low.add(16 * d);
        out = out.add(16);
    }
}

// On normal numbers, discarding 16 low bits changes a component by less
// than 2^-7 times its magnitude. By Cauchy-Schwarz this bounds the absolute
// dot error divided by ||q|| ||x|| too. For at most 8192 multiplies and
// adds, gamma(16384) with u=2^-24 is below 0.00098, including cancellation.
// Limiting both norms to [0.1,10] rules out overflow. Even flushing every
// subnormal term to zero adds less than 1e-28 on this scale. The gap to
// 0.01 also covers binary64 norm, threshold and exact dot roundoff.
// Invalid, extreme and zero norms or an empty shortlist force exact work.
fn screen_threshold(cutoff: f64, query_norm: f64) -> f64 {
    if cutoff > 0.01 && cutoff <= 1.0 && query_norm >= 0.1 && query_norm <= 10.0 {
        (cutoff - 0.01) * query_norm
    } else {
        0.0
    }
}

#[derive(Clone, Copy)]
struct Page {
    matrix: *const f32,
    output: *mut f64,
    rows: usize,
}

struct Batch<'a> {
    pages: &'a [Page],
    query: *const f32,
    dimensions: usize,
    next: AtomicUsize,
    packed: bool,
    threshold: f64,
}

impl Batch<'_> {
    // Relaxed ordering suffices for unique indices. The thread-pool submission
    // publishes all inputs, and waiting joins all writes before JS can return.
    unsafe fn drain(&self) {
        while let Some(page) = self.pages.get(self.next.fetch_add(1, Ordering::Relaxed)) {
            if self.packed {
                screen(
                    page.matrix,
                    self.query,
                    page.output,
                    self.dimensions,
                    page.rows,
                    self.threshold,
                );
                continue;
            }
            compute(
                page.matrix,
                self.query,
                page.output,
                self.dimensions,
                page.rows,
            );
        }
    }
}

#[cfg(windows)]
mod pool {
    use super::*;

    #[link(name = "kernel32", kind = "raw-dylib")]
    extern "system" {
        fn GetActiveProcessorCount(group: u16) -> u32;
        fn CreateThreadpoolWork(
            callback: unsafe extern "system" fn(Handle, *const c_void, Handle),
            context: *const c_void,
            environment: Handle,
        ) -> Handle;
        fn SubmitThreadpoolWork(work: Handle);
        fn WaitForThreadpoolWorkCallbacks(work: Handle, cancel_pending: i32);
        fn CloseThreadpoolWork(work: Handle);
    }

    unsafe extern "system" fn worker(_: Handle, context: *const c_void, _: Handle) {
        (*context.cast::<Batch>()).drain();
    }

    pub(super) unsafe fn run(batch: &Batch, rows: usize) {
        // Large groups only. Limit the total to four participants including
        // the caller. If helpers are unavailable the caller drains every page.
        let helpers = if batch.pages.len() >= 8 && rows * batch.dimensions >= 512 * 1024 {
            (GetActiveProcessorCount(0xffff) / 2).clamp(1, 4) - 1
        } else {
            0
        };
        if helpers == 0 {
            return batch.drain();
        }
        let work = CreateThreadpoolWork(worker, (batch as *const Batch).cast(), null_mut());
        if work.is_null() {
            return batch.drain();
        }
        for _ in 0..helpers {
            SubmitThreadpoolWork(work);
        }
        batch.drain();
        // All pages have been claimed. Cancel callbacks still in the queue
        // and join running callbacks before dropping the stack and JS handles.
        WaitForThreadpoolWorkCallbacks(work, 1);
        CloseThreadpoolWork(work);
    }
}

// score(firstPage, query, output, ...otherPages) also accepts calls from
// older single-page bundles. Pass flat arguments so reading later inputs can
// never run JS getters that could detach earlier buffers.
unsafe extern "C" fn score(env: Handle, info: Handle) -> Handle {
    invoke(env, info, false)
}

// screen(firstPage, query, output, cutoff, queryNorm, ...otherPages)
unsafe extern "C" fn packed_score(env: Handle, info: Handle) -> Handle {
    invoke(env, info, true)
}

unsafe fn invoke(env: Handle, info: Handle, packed: bool) -> Handle {
    let mut argc = MAX_PAGES + 4;
    let mut args = MaybeUninit::<[Handle; MAX_PAGES + 4]>::uninit();
    let extra = if packed { 4 } else { 2 };
    if napi_get_cb_info(
        env,
        info,
        &mut argc,
        args.as_mut_ptr().cast(),
        null_mut(),
        null_mut(),
    ) != 0
        || argc <= extra
        || argc > MAX_PAGES + extra
    {
        return null_mut();
    }
    // Node-API fills every remaining argument slot with undefined.
    let args = args.assume_init_ref();
    let (q, d) = array(env, args[1], FLOAT32);
    let (o, n) = array(env, args[2], FLOAT64);
    if n == 0 || n > MAX_PAGES * MAX_ROWS || d == 0 || d > MAX_DIMENSIONS || n * d > 4 * 1024 * 1024
    {
        return null_mut();
    }
    let mut threshold = 0.0;
    if packed {
        let (mut cutoff, mut norm) = (0.0, 0.0);
        if napi_get_value_double(env, args[3], &mut cutoff) != 0
            || napi_get_value_double(env, args[4], &mut norm) != 0
        {
            return null_mut();
        }
        threshold = screen_threshold(cutoff, norm);
    }
    let overlaps = |data: Handle, len: usize| {
        (data as usize) < (o as usize) + n * 8 && (o as usize) < (data as usize) + len * 4
    };
    if overlaps(q, d) {
        return null_mut();
    }

    let mut pages = [MaybeUninit::<Page>::uninit(); MAX_PAGES];
    let count = argc - extra;
    let matrices = core::iter::once(&args[0])
        .chain(args.iter().skip(extra + 1))
        .take(count);
    let stride = if packed { d + 2 } else { d };
    let mut offset = 0;
    for (page, &arg) in pages.iter_mut().zip(matrices) {
        let (m, len) = array(env, arg, FLOAT32);
        if len == 0 || len > MAX_ROWS * stride || len % (16 * stride) != 0 || overlaps(m, len) {
            return null_mut();
        }
        let rows = len / stride;
        if offset + rows > n {
            return null_mut();
        }
        page.write(Page {
            matrix: m.cast(),
            output: o.cast::<f64>().add(offset),
            rows,
        });
        offset += rows;
    }
    if offset != n {
        return null_mut();
    }
    // Exactly count descriptors initialized. Each output slice is disjoint
    // from every input and from every other slice. No helper uses Node-API.
    let batch = Batch {
        pages: core::slice::from_raw_parts(pages.as_ptr().cast::<Page>(), count),
        query: q.cast(),
        dimensions: d,
        next: AtomicUsize::new(0),
        packed,
        threshold,
    };
    #[cfg(windows)]
    pool::run(&batch, n);
    #[cfg(not(windows))]
    batch.drain();
    args[2]
}

#[no_mangle]
pub unsafe extern "C" fn napi_register_module_v1(env: Handle, exports: Handle) -> Handle {
    // AVX requires hardware support and OS save/restore of both XMM and YMM.
    const MASK: u32 = (1 << 27) | (1 << 28);
    if __cpuid(1).ecx & MASK != MASK || _xgetbv(0) & 6 != 6 {
        return exports;
    }
    let mut result = null_mut();
    if napi_create_function(env, b"score\0".as_ptr(), 5, score, null_mut(), &mut result) != 0 {
        return exports;
    }
    let mut max_pages = null_mut();
    if napi_create_uint32(env, MAX_PAGES as u32, &mut max_pages) != 0
        || napi_set_named_property(env, result, b"maxPages\0".as_ptr(), max_pages) != 0
    {
        return exports;
    }
    if __cpuid(0).eax >= 7 && __cpuid(7).ebx & (1 << 5) != 0 {
        let mut packed = null_mut();
        if napi_create_function(
            env,
            b"screen\0".as_ptr(),
            6,
            packed_score,
            null_mut(),
            &mut packed,
        ) != 0
            || napi_set_named_property(env, result, b"screen\0".as_ptr(), packed) != 0
        {
            return exports;
        }
    }
    result
}

#[cfg(windows)]
#[no_mangle]
pub static _fltused: i32 = 0;
#[cfg(windows)]
#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    unsafe { core::arch::asm!("ud2", options(noreturn)) }
}
