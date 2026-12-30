;; Signed byte document codes and signed i16 query. The host rounds each
;; dimension up to a multiple of 32 and bounds the absolute dot by INT32_MAX.
;; Layout (in bytes) query at 0, output at 16384, rows at or after 65536.
(module
  (import "env" "memory" (memory 1 4096))
  (func (export "dots") (param $base i32) (param $stride i32) (param $count i32)
    (local $out i32) (local $x i32) (local $q i32)
    (local $a v128) (local $b v128)
    (local.set $out (i32.const 16384))
    (loop $row
      (local.set $x (local.get $base))
      (local.set $base (i32.add (local.get $base) (local.get $stride)))
      (local.set $q (i32.const 0))
      (local.set $a (v128.const i32x4 0 0 0 0))
      (local.set $b (local.get $a))
      (loop $inner
        (local.set $a (i32x4.add (local.get $a) (i32x4.dot_i16x8_s
          (v128.load8x8_s (local.get $x)) (v128.load (local.get $q)))))
        (local.set $b (i32x4.add (local.get $b) (i32x4.dot_i16x8_s
          (v128.load8x8_s offset=8 (local.get $x)) (v128.load offset=16 (local.get $q)))))
        (local.set $a (i32x4.add (local.get $a) (i32x4.dot_i16x8_s
          (v128.load8x8_s offset=16 (local.get $x)) (v128.load offset=32 (local.get $q)))))
        (local.set $b (i32x4.add (local.get $b) (i32x4.dot_i16x8_s
          (v128.load8x8_s offset=24 (local.get $x)) (v128.load offset=48 (local.get $q)))))
        (local.set $x (i32.add (local.get $x) (i32.const 32)))
        (local.set $q (i32.add (local.get $q) (i32.const 64)))
        (br_if $inner (i32.lt_u (local.get $x) (local.get $base))))
      (local.set $a (i32x4.add (local.get $a) (local.get $b)))
      (i32.store (local.get $out)
        (i32.add (i32.add (i32x4.extract_lane 0 (local.get $a)) (i32x4.extract_lane 1 (local.get $a)))
                 (i32.add (i32x4.extract_lane 2 (local.get $a)) (i32x4.extract_lane 3 (local.get $a)))))
      (local.set $out (i32.add (local.get $out) (i32.const 4)))
      (br_if $row (local.tee $count (i32.sub (local.get $count) (i32.const 1)))))))
