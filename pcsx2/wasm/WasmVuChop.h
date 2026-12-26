// SPDX-FileCopyrightText: 2002-2026 PCSX2 Dev Team
// SPDX-License-Identifier: GPL-3.0+

// Bit-exact WebAssembly SIMD128 and scalar emitters for PS2 VU0 ChopZero (round-toward-zero + FTZ)
// floating-point arithmetic, matching WasmVuAdd/Sub/Mul/Div/Sqrt and intToFloatChop in pcsx2/VUops.cpp.
// Shared by the VU0 micro-mode JIT (VU1JitEmit.cpp) and the EE COP2 macro-mode JIT (EEJit.cpp) so
// VuAddSubHack games execute VU0/COP2 natively without falling back to the C++ interpreters.

#pragma once

#include "WasmEmitter.h"

#include <bit>

namespace WasmJit
{
	// Demotes an f64x2 vector in `d_loc` to two f32 lanes in the low 64 bits with round-toward-zero
	// (before subnormal flush). Clobbers `d_loc` and `f_loc`; leaves the v128 result on the stack.
	inline void EmitChopRoundF64x2(Function& f, u32 d_loc, u32 f_loc)
	{
		static constexpr u8 kPack64To32[16] = {0, 1, 2, 3, 8, 9, 10, 11, 0, 1, 2, 3, 8, 9, 10, 11};
		f.local_get(d_loc);
		f.simd(Simd::F32x4DemoteF64x2Zero);
		f.local_tee(f_loc);
		f.local_get(f_loc);
		f.simd(Simd::F64x2PromoteLowF32x4);
		f.simd(Simd::F64x2Abs);
		f.local_get(d_loc);
		f.simd(Simd::F64x2Abs);
		f.simd(Simd::F64x2Gt);
		f.shuffle1(kPack64To32, d_loc);
		f.simd(Simd::I32x4Add); // adding -1 subtracts 1 ULP where |f| > |d|
	}

	// Flushes f32 subnormals to signed zero across all 4 lanes: if ((bits & 0x7f800000) == 0) bits &= 0x80000000.
	// Consumes a v128 from the stack and leaves the flushed v128 on the stack; clobbers `tmp_loc`.
	inline void EmitChopFlushSubnormals(Function& f, u32 tmp_loc)
	{
		f.local_tee(tmp_loc);
		f.local_get(tmp_loc);
		f.v128_pooled_i32x4(0x7f800000u, 0x7f800000u, 0x7f800000u, 0x7f800000u);
		f.simd(Simd::V128And);
		f.v128_pooled_i32x4(0, 0, 0, 0);
		f.simd(Simd::I32x4Eq);
		f.v128_pooled_i32x4(0x7fffffffu, 0x7fffffffu, 0x7fffffffu, 0x7fffffffu);
		f.simd(Simd::V128And);
		f.simd(Simd::V128AndNot); // bits & ~(is_sub & 0x7fffffff)
	}

	// Bit-exact 4-lane WasmVuMul(a, b) for clamped f32x4 operands in `a_loc`, `b_loc` (not modified).
	// `dest`: VU xyzw bitmask (0x8=X, 0x4=Y, 0x2=Z, 0x1=W); lanes outside `dest` are unused.
	// Scratch v128 locals `t0`, `t1`, `t2` must be distinct from `a_loc` and `b_loc`.
	inline void EmitChopMulF32x4(Function& f, u32 a_loc, u32 b_loc, u32 dest, u32 t0, u32 t1, u32 t2)
	{
		static constexpr u8 kHiLanes[16] = {8, 9, 10, 11, 12, 13, 14, 15, 8, 9, 10, 11, 12, 13, 14, 15};
		static constexpr u8 kMergeLoHi[16] = {0, 1, 2, 3, 4, 5, 6, 7, 16, 17, 18, 19, 20, 21, 22, 23};
		static constexpr u8 kToHi[16] = {0, 1, 2, 3, 4, 5, 6, 7, 0, 1, 2, 3, 4, 5, 6, 7};
		const bool need_lo = (dest & 0xC) != 0;
		const bool need_hi = (dest & 0x3) != 0;
		if (!need_lo && !need_hi)
		{
			f.v128_pooled_i32x4(0, 0, 0, 0);
			return;
		}
		if (need_lo)
		{
			f.local_get(a_loc);
			f.simd(Simd::F64x2PromoteLowF32x4);
			f.local_get(b_loc);
			f.simd(Simd::F64x2PromoteLowF32x4);
			f.simd(Simd::F64x2Mul);
			f.local_set(t0);
			EmitChopRoundF64x2(f, t0, t1);
			if (need_hi)
				f.local_set(t2);
		}
		if (need_hi)
		{
			f.local_get(a_loc);
			f.local_get(a_loc);
			f.shuffle(kHiLanes);
			f.simd(Simd::F64x2PromoteLowF32x4);
			f.local_get(b_loc);
			f.local_get(b_loc);
			f.shuffle(kHiLanes);
			f.simd(Simd::F64x2PromoteLowF32x4);
			f.simd(Simd::F64x2Mul);
			f.local_set(t0);
			EmitChopRoundF64x2(f, t0, t1);
			if (need_lo)
			{
				f.local_set(t1);
				f.local_get(t2);
				f.local_get(t1);
				f.shuffle(kMergeLoHi);
			}
			else
			{
				f.shuffle1(kToHi, t0);
			}
		}
		EmitChopFlushSubnormals(f, t0);
	}

	// Bit-exact 4-lane WasmVuAdd(a, b) or WasmVuSub(a, b) for clamped f32x4 operands in `a_loc`, `b_loc`
	// (neither modified). Scratch v128 locals `t0`, `t1`, `t2`, `t3` must be distinct from `a_loc` and `b_loc`.
	inline void EmitChopAddSubF32x4(
		Function& f, u32 a_loc, u32 b_loc, bool is_sub, u32 dest, u32 t0, u32 t1, u32 t2, u32 t3)
	{
		static constexpr u8 kHiLanes[16] = {8, 9, 10, 11, 12, 13, 14, 15, 8, 9, 10, 11, 12, 13, 14, 15};
		static constexpr u8 kMergeLoHi[16] = {0, 1, 2, 3, 4, 5, 6, 7, 16, 17, 18, 19, 20, 21, 22, 23};
		static constexpr u8 kToHi[16] = {0, 1, 2, 3, 4, 5, 6, 7, 0, 1, 2, 3, 4, 5, 6, 7};
		const bool need_lo = (dest & 0xC) != 0;
		const bool need_hi = (dest & 0x3) != 0;
		if (!need_lo && !need_hi)
		{
			f.v128_pooled_i32x4(0, 0, 0, 0);
			return;
		}
		u32 b_use = b_loc;
		if (is_sub)
		{
			f.local_get(b_loc);
			f.v128_pooled_i32x4(0x80000000u, 0x80000000u, 0x80000000u, 0x80000000u);
			f.simd(Simd::V128Xor);
			f.local_set(t3);
			b_use = t3;
		}
		if (need_lo)
		{
			f.local_get(a_loc);
			f.simd(Simd::F64x2PromoteLowF32x4);
			f.local_get(b_use);
			f.simd(Simd::F64x2PromoteLowF32x4);
			f.simd(Simd::F64x2Add);
			f.local_set(t0);
			EmitChopRoundF64x2(f, t0, t1);
			if (need_hi)
				f.local_set(t2);
		}
		if (need_hi)
		{
			f.local_get(a_loc);
			f.local_get(a_loc);
			f.shuffle(kHiLanes);
			f.simd(Simd::F64x2PromoteLowF32x4);
			f.local_get(b_use);
			f.local_get(b_use);
			f.shuffle(kHiLanes);
			f.simd(Simd::F64x2PromoteLowF32x4);
			f.simd(Simd::F64x2Add);
			f.local_set(t0);
			EmitChopRoundF64x2(f, t0, t1);
			if (need_lo)
			{
				f.local_set(t1);
				f.local_get(t2);
				f.local_get(t1);
				f.shuffle(kMergeLoHi);
			}
			else
			{
				f.shuffle1(kToHi, t0);
			}
		}
		EmitChopFlushSubnormals(f, t0);
		f.local_set(t2); // sum_chop

		// Exact |ea - eb| >= 26 handling for nonzero clamped inputs (matching WasmVuAdd lines 53-56).
		f.local_get(a_loc);
		f.v128_pooled_i32x4(0x7f800000u, 0x7f800000u, 0x7f800000u, 0x7f800000u);
		f.simd(Simd::V128And);
		f.local_set(t0); // ea
		f.local_get(b_use);
		f.v128_pooled_i32x4(0x7f800000u, 0x7f800000u, 0x7f800000u, 0x7f800000u);
		f.simd(Simd::V128And);
		f.local_set(t1); // eb

		// diff >= 26 && eb != 0: ((ab ^ bb) < 0) ? (ab - 1) : ab
		f.local_get(a_loc);
		f.local_get(a_loc);
		f.local_get(b_use);
		f.simd(Simd::V128Xor);
		f.i32_const(31);
		f.simd(Simd::I32x4ShrS);
		f.simd(Simd::I32x4Add);
		f.local_get(t2);
		f.local_get(t1);
		f.v128_pooled_i32x4(0, 0, 0, 0);
		f.simd(Simd::I32x4Ne);
		f.local_get(t0);
		f.local_get(t1);
		f.simd(Simd::I32x4Sub);
		f.v128_pooled_i32x4(26u << 23, 26u << 23, 26u << 23, 26u << 23);
		f.simd(Simd::I32x4GeS);
		f.simd(Simd::V128And);
		f.simd(Simd::V128Bitselect);
		f.local_set(t2);

		// diff <= -26 && ea != 0: ((ab ^ bb) < 0) ? (bb - 1) : bb
		f.local_get(b_use);
		f.local_get(a_loc);
		f.local_get(b_use);
		f.simd(Simd::V128Xor);
		f.i32_const(31);
		f.simd(Simd::I32x4ShrS);
		f.simd(Simd::I32x4Add);
		f.local_get(t2);
		f.local_get(t0);
		f.v128_pooled_i32x4(0, 0, 0, 0);
		f.simd(Simd::I32x4Ne);
		f.local_get(t1);
		f.local_get(t0);
		f.simd(Simd::I32x4Sub);
		f.v128_pooled_i32x4(26u << 23, 26u << 23, 26u << 23, 26u << 23);
		f.simd(Simd::I32x4GeS);
		f.simd(Simd::V128And);
		f.simd(Simd::V128Bitselect);
	}

	// Bit-exact 4-lane intToFloatChop<off>(s32) for i32x4 in `src_loc` (not modified).
	inline void EmitChopItofF32x4(Function& f, u32 src_loc, u32 off, u32 dest, u32 t0, u32 t1, u32 t2)
	{
		static constexpr u8 kHiLanes[16] = {8, 9, 10, 11, 12, 13, 14, 15, 8, 9, 10, 11, 12, 13, 14, 15};
		static constexpr u8 kMergeLoHi[16] = {0, 1, 2, 3, 4, 5, 6, 7, 16, 17, 18, 19, 20, 21, 22, 23};
		static constexpr u8 kToHi[16] = {0, 1, 2, 3, 4, 5, 6, 7, 0, 1, 2, 3, 4, 5, 6, 7};
		const bool need_lo = (dest & 0xC) != 0;
		const bool need_hi = (dest & 0x3) != 0;
		if (!need_lo && !need_hi)
		{
			f.v128_pooled_i32x4(0, 0, 0, 0);
			return;
		}
		const double scale = off ? static_cast<double>(std::bit_cast<float>(0x3f800000u - (off << 23))) : 1.0;
		if (need_lo)
		{
			f.local_get(src_loc);
			f.simd(Simd::F64x2ConvertLowI32x4S);
			if (off)
			{
				f.v128_pooled_f64x2(scale, scale);
				f.simd(Simd::F64x2Mul);
			}
			f.local_set(t0);
			EmitChopRoundF64x2(f, t0, t1);
			if (need_hi)
				f.local_set(t2);
		}
		if (need_hi)
		{
			f.local_get(src_loc);
			f.local_get(src_loc);
			f.shuffle(kHiLanes);
			f.simd(Simd::F64x2ConvertLowI32x4S);
			if (off)
			{
				f.v128_pooled_f64x2(scale, scale);
				f.simd(Simd::F64x2Mul);
			}
			f.local_set(t0);
			EmitChopRoundF64x2(f, t0, t1);
			if (need_lo)
			{
				f.local_set(t1);
				f.local_get(t2);
				f.local_get(t1);
				f.shuffle(kMergeLoHi);
			}
			else
			{
				f.shuffle1(kToHi, t0);
			}
		}
		EmitChopFlushSubnormals(f, t0);
	}

	// Bit-exact scalar WasmRoundF64ToF32Chop(double d): consumes f64 from the stack, leaves f32 on the stack.
	inline void EmitChopRoundF64ToF32(Function& f, u32 d_f64_loc, u32 f_f32_loc, u32 bits_i32_loc)
	{
		f.local_tee(d_f64_loc);
		f.f32_demote_f64();
		f.local_tee(f_f32_loc);
		f.i32_reinterpret_f32();
		f.local_get(f_f32_loc);
		f.f64_promote_f32();
		f.f64_abs();
		f.local_get(d_f64_loc);
		f.f64_abs();
		f.f64_gt();
		f.i32_sub();
		f.local_tee(bits_i32_loc);
		f.local_get(bits_i32_loc);
		f.i32_const(static_cast<s32>(0x80000000u));
		f.i32_and();
		f.local_get(bits_i32_loc);
		f.i32_const(0x7f800000);
		f.i32_and();
		f.select();
		f.f32_reinterpret_i32();
	}
} // namespace WasmJit
