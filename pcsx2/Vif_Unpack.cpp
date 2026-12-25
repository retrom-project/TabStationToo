// SPDX-FileCopyrightText: 2002-2026 PCSX2 Dev Team
// SPDX-License-Identifier: GPL-3.0+

#include "Common.h"
#include "Vif.h"
#include "Vif_Dma.h"
#include "Vif_Dynarec.h"
#include "MTVU.h"

#ifdef ARCH_WASM
#include <wasm_simd128.h>
#endif

enum UnpackOffset {
	OFFSET_X = 0,
	OFFSET_Y = 1,
	OFFSET_Z = 2,
	OFFSET_W = 3
};

static __fi u32 setVifRow(vifStruct& vif, u32 reg, u32 data) {
	vif.MaskRow._u32[reg] = data;
	return data;
}

// cycle derives from vif.cl
// mode derives from vifRegs.mode
template< uint idx, uint mode, bool doMask >
static __ri void writeXYZW(u32 offnum, u32 &dest, u32 data) {
	int n = 0;

	vifStruct& vif = MTVU_VifX;

	if (doMask) {
		const VIFregisters& regs = MTVU_VifXRegs;
		switch (vif.cl) {
			case 0:  n = (regs.mask >> (offnum * 2)) & 0x3;		break;
			case 1:  n = (regs.mask >> ( 8 + (offnum * 2))) & 0x3;	break;
			case 2:  n = (regs.mask >> (16 + (offnum * 2))) & 0x3;	break;
			default: n = (regs.mask >> (24 + (offnum * 2))) & 0x3;	break;
		}
	}

	// Four possible types of masking are handled below:
	//   0 - Data
	//   1 - MaskRow
	//   2 - MaskCol
	//   3 - Write protect

	switch (n) {
		case 0:
			switch (mode) {
				case 1:  dest = data + vif.MaskRow._u32[offnum]; break;
				case 2:  dest = setVifRow(vif, offnum, vif.MaskRow._u32[offnum] + data); break;
				case 3:  dest = setVifRow(vif, offnum, data); break;
				default: dest = data; break;
			}
			break;
		case 1: dest = vif.MaskRow._u32[offnum]; break;
		case 2: dest = vif.MaskCol._u32[std::min(vif.cl,3)]; break;
		case 3: break;
	}
}
#define tParam idx,mode,doMask

template < uint idx, uint mode, bool doMask, class T >
static void UNPACK_S(u32* dest, const T* src)
{
	u32 data = *src;

	//S-# will always be a complete packet, no matter what. So we can skip the offset bits
	writeXYZW<tParam>(OFFSET_X, *(dest+0), data);
	writeXYZW<tParam>(OFFSET_Y, *(dest+1), data);
	writeXYZW<tParam>(OFFSET_Z, *(dest+2), data);
	writeXYZW<tParam>(OFFSET_W, *(dest+3), data);
}

// The PS2 console actually writes v1v0v1v0 for all V2 unpacks -- the second v1v0 pair
// being officially "indeterminate" but some games very much depend on it.
template < uint idx, uint mode, bool doMask, class T >
static void UNPACK_V2(u32* dest, const T* src)
{
	writeXYZW<tParam>(OFFSET_X, *(dest+0), *(src+0));
	writeXYZW<tParam>(OFFSET_Y, *(dest+1), *(src+1));
	writeXYZW<tParam>(OFFSET_Z, *(dest+2), *(src+0));
	writeXYZW<tParam>(OFFSET_W, *(dest+3), *(src+1));
}

// V3 and V4 unpacks both use the V4 unpack logic, even though most of the OFFSET_W fields
// during V3 unpacking end up being overwritten by the next unpack.  This is confirmed real
// hardware behavior that games such as Ape Escape 3 depend on.
template < uint idx, uint mode, bool doMask, class T >
static void UNPACK_V4(u32* dest, const T* src)
{
	writeXYZW<tParam>(OFFSET_X, *(dest+0), *(src+0));
	writeXYZW<tParam>(OFFSET_Y, *(dest+1), *(src+1));
	writeXYZW<tParam>(OFFSET_Z, *(dest+2), *(src+2));
	writeXYZW<tParam>(OFFSET_W, *(dest+3), *(src+3));
}

// V4_5 unpacks do not support the MODE register, and act as mode==0 always.
template< uint idx, bool doMask >
static void UNPACK_V4_5(u32 *dest, const u32* src)
{
	u32 data = *src;

	writeXYZW<idx,0,doMask>(OFFSET_X, *(dest+0),	((data & 0x001f) << 3));
	writeXYZW<idx,0,doMask>(OFFSET_Y, *(dest+1),	((data & 0x03e0) >> 2));
	writeXYZW<idx,0,doMask>(OFFSET_Z, *(dest+2),	((data & 0x7c00) >> 7));
	writeXYZW<idx,0,doMask>(OFFSET_W, *(dest+3),	((data & 0x8000) >> 8));
}

static void UNPACK_INVALID(u32* dest, const u32* src)
{
	Console.Warning("Vpu/Vif: Invalid Unpack");
}

// =====================================================================================================

// --------------------------------------------------------------------------------------
//  Main table for function unpacking.
// --------------------------------------------------------------------------------------
// The extra data bsize/dsize/etc are all duplicated between the doMask enabled and
// disabled versions.  This is probably simpler and more efficient than bothering
// to generate separate tables.
//
// The double-cast function pointer nonsense is to appease GCC, which gives some rather
// cryptic error about being unable to deduce the type parameters (I think it's a bug
// relating to __fastcall, which I recall having some other places as well).  It's fixed
// by explicitly casting the function to itself prior to casting it to what we need it
// to be cast as. --air
//

#define _upk              (UNPACKFUNCTYPE)
#define _unpk(usn, bits)  (UNPACKFUNCTYPE_##usn##bits)
#define _unpk_invalid     (UNPACKFUNCTYPE)UNPACK_INVALID

#define UnpackFuncSet( vt, idx, mode, usn, doMask ) \
	(UNPACKFUNCTYPE)_unpk(u,32)		UNPACK_##vt<idx, mode, doMask, u32>, \
	(UNPACKFUNCTYPE)_unpk(usn,16)	UNPACK_##vt<idx, mode, doMask, usn##16>, \
	(UNPACKFUNCTYPE)_unpk(usn,8)	UNPACK_##vt<idx, mode, doMask, usn##8> \

#define UnpackV4_5set(idx, doMask) \
	(UNPACKFUNCTYPE)_unpk(u,32) UNPACK_V4_5<idx, doMask> \

#define UnpackModeSet(idx, mode) \
	UnpackFuncSet( S,  idx, mode, s, 0 ), _unpk_invalid,  \
	UnpackFuncSet( V2, idx, mode, s, 0 ), _unpk_invalid,  \
	UnpackFuncSet( V4, idx, mode, s, 0 ), _unpk_invalid,  \
	UnpackFuncSet( V4, idx, mode, s, 0 ), UnpackV4_5set(idx, 0), \
 \
	UnpackFuncSet( S,  idx, mode, s, 1 ), _unpk_invalid,  \
	UnpackFuncSet( V2, idx, mode, s, 1 ), _unpk_invalid,  \
	UnpackFuncSet( V4, idx, mode, s, 1 ), _unpk_invalid,  \
	UnpackFuncSet( V4, idx, mode, s, 1 ), UnpackV4_5set(idx, 1), \
 \
	UnpackFuncSet( S,  idx, mode, u, 0 ), _unpk_invalid,  \
	UnpackFuncSet( V2, idx, mode, u, 0 ), _unpk_invalid,  \
	UnpackFuncSet( V4, idx, mode, u, 0 ), _unpk_invalid,  \
	UnpackFuncSet( V4, idx, mode, u, 0 ), UnpackV4_5set(idx, 0), \
 \
	UnpackFuncSet( S,  idx, mode, u, 1 ), _unpk_invalid,  \
	UnpackFuncSet( V2, idx, mode, u, 1 ), _unpk_invalid,  \
	UnpackFuncSet( V4, idx, mode, u, 1 ), _unpk_invalid,  \
	UnpackFuncSet( V4, idx, mode, u, 1 ), UnpackV4_5set(idx, 1)

alignas(16) const UNPACKFUNCTYPE VIFfuncTable[2][4][4 * 4 * 2 * 2] =
{
	{
		{ UnpackModeSet(0,0) },
		{ UnpackModeSet(0,1) },
		{ UnpackModeSet(0,2) },
		{ UnpackModeSet(0,3) }
	},

	{
		{ UnpackModeSet(1,0) },
		{ UnpackModeSet(1,1) },
		{ UnpackModeSet(1,2) },
		{ UnpackModeSet(1,3) }
	}
};

//----------------------------------------------------------------------------
// Unpack Setup Code
//----------------------------------------------------------------------------

_vifT void vifUnpackSetup(const u32 *data) {

	vifStruct& vifX = GetVifX;

	GetVifX.unpackcalls++;

	if (GetVifX.unpackcalls > 3)
	{
		vifExecQueue(idx);
	}
	//if (!idx) vif0FLUSH(); // Only VU0?

	vifX.usn   = (vifXRegs.code >> 14) & 0x01;
	int vifNum = (vifXRegs.code >> 16) & 0xff;

	if (vifNum == 0) vifNum = 256;
	vifXRegs.num =  vifNum;

	// This is for use when XGKick is synced as VIF can overwrite XG Kick data as it's transferring out
	// Test with Aggressive Inline Skating, or K-1 Premium 2005 Dynamite!
	// VU currently flushes XGKICK on VU1 end so no need for this, yet
	/*if (idx == 1 && VU1.xgkickenable && !(VU0.VI[REG_TPC].UL & 0x100))
	{
		// Catch up first, then the unpack cycles
		_vuXGKICKTransfer(cpuRegs.cycle - VU1.xgkicklastcycle, false);
		_vuXGKICKTransfer(vifNum * 2, false);
	}*/

	// Traditional-style way of calculating the gsize, based on VN/VL parameters.
	// Useful when VN/VL are known template params, but currently they are not so we use
	// the LUT instead (for now).
	//uint vl = vifX.cmd & 0x03;
	//uint vn = (vifX.cmd >> 2) & 0x3;
	//uint gsize = ((32 >> vl) * (vn+1)) / 8;

	const u8& gsize = nVifT[vifX.cmd & 0x0f];

	uint wl = vifXRegs.cycle.wl ? vifXRegs.cycle.wl : 256;

	if (wl <= vifXRegs.cycle.cl) { //Skipping write
		vifX.tag.size = ((vifNum * gsize) + 3) / 4;
	}
	else { //Filling write
		int n = vifXRegs.cycle.cl * (vifNum / wl) +
		        _limit(vifNum % wl, vifXRegs.cycle.cl);

		vifX.tag.size = ((n * gsize) + 3) >> 2;
	}

	u32 addr = vifXRegs.code;
	if (idx && ((addr>>15)&1)) addr += vif1Regs.tops;
	vifX.tag.addr = (addr<<4) & (idx ? 0x3ff0 : 0xff0);

	VIF_LOG("Unpack VIF%x, QWC %x tagsize %x", idx, vifNum, vifX.tag.size);

	vifX.cl			 = 0;
	vifX.tag.cmd	 = vifX.cmd;
	GetVifX.pass	 = 1;

	//Ugh things are never easy.
	//Alright, in most cases with V2 and V3 we only need to know if its offset 32bits.
	//However in V3-16 if the data it requires ends on a QW boundary of the source data
	//the W vector becomes 0, so we need to know how far through the current QW the data begins.
	//same happens with V3 8
	vifX.start_aligned = 4-((vifX.vifpacketsize-1) & 0x3);
	//DevCon.Warning("Aligned %d packetsize at data start %d", vifX.start_aligned, vifX.vifpacketsize - 1);
}

template void vifUnpackSetup<0>(const u32 *data);
template void vifUnpackSetup<1>(const u32 *data);

alignas(16) nVifStruct nVif[2];

// Interpreter-style SSE unpacks.  Array layout matches the interpreter C unpacks.
//  ([USN][Masking][Unpack Type]) [curCycle]
alignas(16) nVifCall nVifUpk[(2 * 2 * 16) * 4];

// This is used by the interpreted SSE unpacks only.  Recompiled SSE unpacks
// and the interpreted C unpacks use the vif.MaskRow/MaskCol members directly.
//  [MaskNumber][CycleNumber][Vector]
alignas(16) u32 nVifMask[3][4][4] = {};

// Number of bytes of data in the source stream needed for each vector.
// [equivalent to ((32 >> VL) * (VN+1)) / 8]
alignas(16) const u8 nVifT[16] = {
	4, // S-32
	2, // S-16
	1, // S-8
	0, // ----
	8, // V2-32
	4, // V2-16
	2, // V2-8
	0, // ----
	12,// V3-32
	6, // V3-16
	3, // V3-8
	0, // ----
	16,// V4-32
	8, // V4-16
	4, // V4-8
	2, // V4-5
};

// ----------------------------------------------------------------------------
template <int idx, bool doMode, bool isFill>
__ri void _nVifUnpackLoop(const u8* data);

typedef void FnType_VifUnpackLoop(const u8* data);
typedef FnType_VifUnpackLoop* Fnptr_VifUnpackLoop;

// Unpacks Until 'Num' is 0
alignas(16) static const Fnptr_VifUnpackLoop UnpackLoopTable[2][2][2] = {
	{
		{_nVifUnpackLoop<0, 0, 0>, _nVifUnpackLoop<0, 0, 1>},
		{_nVifUnpackLoop<0, 1, 0>, _nVifUnpackLoop<0, 1, 1>},
	},
	{
		{_nVifUnpackLoop<1, 0, 0>, _nVifUnpackLoop<1, 0, 1>},
		{_nVifUnpackLoop<1, 1, 0>, _nVifUnpackLoop<1, 1, 1>},
	},
};
// ----------------------------------------------------------------------------

void resetNewVif(int idx)
{
	// Safety Reset : Reassign all VIF structure info, just in case the VU1 pointers have
	// changed for some reason.

	nVif[idx].idx   = idx;
	nVif[idx].bSize = 0;
	std::memset(nVif[idx].buffer, 0, sizeof(nVif[idx].buffer));

	if constexpr (newVifDynaRec)
		dVifReset(idx);
}

void releaseNewVif(int idx)
{
}

static __fi u8* getVUptr(uint idx, int offset)
{
	return (u8*)(vuRegs[idx].Mem + (offset & (idx ? 0x3ff0 : 0xff0)));
}


_vifT int nVifUnpack(const u8* data)
{
	nVifStruct&   v       = nVif[idx];
	vifStruct&    vif     = GetVifX;
	VIFregisters& vifRegs = vifXRegs;

	const uint wl     = vifRegs.cycle.wl ? vifRegs.cycle.wl : 256;
	const uint ret    = std::min(vif.vifpacketsize, vif.tag.size);
	const bool isFill = (vifRegs.cycle.cl < wl);
	s32        size   = ret << 2;

	if (ret == vif.tag.size) // Full Transfer
	{
		if (v.bSize) // Last transfer was partial
		{
			memcpy(&v.buffer[v.bSize], data, size);
			v.bSize += size;
			size = v.bSize;
			data = v.buffer;

			vif.cl = 0;
			vifRegs.num = (vifXRegs.code >> 16) & 0xff; // grab NUM form the original VIFcode input.
			if (!vifRegs.num)
				vifRegs.num = 256;
		}

		if (!idx || !THREAD_VU1)
		{
			if constexpr (newVifDynaRec)
				dVifUnpack<idx>(data, isFill);
			else
				_nVifUnpack(idx, data, vifRegs.mode, isFill);
		}
		else
			vu1Thread.VifUnpack(vif, vifRegs, (u8*)data, size);

		vif.pass     = 0;
		vif.tag.size = 0;
		vif.cmd      = 0;
		vifRegs.num  = 0;
		v.bSize      = 0;
	}
	else // Partial Transfer
	{
		memcpy(&v.buffer[v.bSize], data, size);
		v.bSize += size;
		vif.tag.size -= ret;

		const u8& vSize = nVifT[vif.cmd & 0x0f];

		// We need to provide accurate accounting of the NUM register, in case games decided
		// to read back from it mid-transfer.  Since so few games actually use partial transfers
		// of VIF unpacks, this code should not be any bottleneck.

		if (!isFill)
		{
			vifRegs.num -= (size / vSize);
		}
		else
		{
			int dataSize = (size / vSize);
			vifRegs.num = vifRegs.num - (((dataSize / vifRegs.cycle.cl) * (vifRegs.cycle.wl - vifRegs.cycle.cl)) + dataSize);
		}
	}

	return ret;
}

template int nVifUnpack<0>(const u8* data);
template int nVifUnpack<1>(const u8* data);

// This is used by the interpreted SSE unpacks only.  Recompiled SSE unpacks
// and the interpreted C unpacks use the vif.MaskRow/MaskCol members directly.
static void setMasks(const vifStruct& vif, const VIFregisters& v)
{
	for (int i = 0; i < 16; i++)
	{
		int m = (v.mask >> (i * 2)) & 3;
		switch (m)
		{
			case 0: // Data
				nVifMask[0][i / 4][i % 4] = 0xffffffff;
				nVifMask[1][i / 4][i % 4] = 0;
				nVifMask[2][i / 4][i % 4] = 0;
				break;
			case 1: // MaskRow
				nVifMask[0][i / 4][i % 4] = 0;
				nVifMask[1][i / 4][i % 4] = 0;
				nVifMask[2][i / 4][i % 4] = vif.MaskRow._u32[i % 4];
				break;
			case 2: // MaskCol
				nVifMask[0][i / 4][i % 4] = 0;
				nVifMask[1][i / 4][i % 4] = 0;
				nVifMask[2][i / 4][i % 4] = vif.MaskCol._u32[i / 4];
				break;
			case 3: // Write Protect
				nVifMask[0][i / 4][i % 4] = 0;
				nVifMask[1][i / 4][i % 4] = 0xffffffff;
				nVifMask[2][i / 4][i % 4] = 0;
				break;
		}
	}
}

// ----------------------------------------------------------------------------
//  Unpacking Optimization notes:
// ----------------------------------------------------------------------------
// Some games send a LOT of single-cycle packets (God of War, SotC, TriAce games, etc),
// so we always need to be weary of keeping loop setup code optimized.  It's not always
// a "win" to move code outside the loop, like normally in most other loop scenarios.
//
// The biggest bottleneck of the current code is the call/ret needed to invoke the SSE
// unpackers.  A better option is to generate the entire vifRegs.num loop code as part
// of the SSE template, and inline the SSE code into the heart of it.  This both avoids
// the call/ret and opens the door for resolving some register dependency chains in the
// current emitted functions.  (this is what zero's SSE does to get it's final bit of
// speed advantage over the new vif). --air
//
// The BEST optimizatin strategy here is to use data available to us from the UNPACK dispatch
// -- namely the unpack type and mask flag -- in combination mode and usn values -- to
// generate ~600 special versions of this function.  But since it's an interpreter, who gives
// a crap?  Really? :p
//

#ifdef ARCH_WASM
static __fi v128_t wasmUnpackLoadVec(int upk, int usn, const u8* s)
{
	switch (upk)
	{
		case 0x00: // S-32
			return wasm_v128_load32_splat(s);
		case 0x01: // S-16
			if (usn)
			{
				u16 v;
				std::memcpy(&v, s, 2);
				return wasm_i32x4_splat(static_cast<u32>(v));
			}
			else
			{
				s16 v;
				std::memcpy(&v, s, 2);
				return wasm_i32x4_splat(static_cast<s32>(v));
			}
		case 0x02: // S-8
			return usn ? wasm_i32x4_splat(static_cast<u32>(*s)) :
			             wasm_i32x4_splat(static_cast<s32>(static_cast<s8>(*s)));
		case 0x04: // V2-32
			return wasm_v128_load64_splat(s);
		case 0x05: // V2-16
		{
			const v128_t raw = wasm_v128_load32_zero(s);
			const v128_t ext = usn ? wasm_u32x4_extend_low_u16x8(raw) : wasm_i32x4_extend_low_i16x8(raw);
			return wasm_i64x2_shuffle(ext, ext, 0, 0);
		}
		case 0x06: // V2-8
			if (usn)
				return wasm_i32x4_make(s[0], s[1], s[0], s[1]);
			else
			{
				const s32 x = static_cast<s8>(s[0]), y = static_cast<s8>(s[1]);
				return wasm_i32x4_make(x, y, x, y);
			}
		case 0x08: // V3-32 (reads 16B like UNPACK_V4)
		case 0x0C: // V4-32
			return wasm_v128_load(s);
		case 0x09: // V3-16 (reads 8B like UNPACK_V4)
		case 0x0D: // V4-16
		{
			const v128_t raw = wasm_v128_load64_zero(s);
			return usn ? wasm_u32x4_extend_low_u16x8(raw) : wasm_i32x4_extend_low_i16x8(raw);
		}
		case 0x0A: // V3-8 (reads 4B like UNPACK_V4)
		case 0x0E: // V4-8
		{
			const v128_t raw = wasm_v128_load32_zero(s);
			return usn ? wasm_u32x4_extend_low_u16x8(wasm_u16x8_extend_low_u8x16(raw)) :
			             wasm_i32x4_extend_low_i16x8(wasm_i16x8_extend_low_i8x16(raw));
		}
		case 0x0F: // V4-5
		{
			u16 d;
			std::memcpy(&d, s, 2);
			return wasm_i32x4_make((d & 0x001f) << 3, (d & 0x03e0) >> 2, (d & 0x7c00) >> 7, (d & 0x8000) >> 8);
		}
		default:
			return wasm_i32x4_const_splat(0);
	}
}

template <int idx>
static bool wasmVifUnpackFast(vifStruct& vif, VIFregisters& vifRegs, const u8* data, int skipSize)
{
	const uint wl = vifRegs.cycle.wl;
	if (wl == 0)
		return false;

	const int upk = vif.cmd & 0x0f;
	const u32 vSize = nVifT[upk];
	if (vSize == 0)
		return false;

	const bool doMask = (vif.cmd & 0x10) != 0;
	const int usn = !!vif.usn;
	const uint num = vifRegs.num;
	const u32 mem_size = idx ? 0x4000 : 0x1000;
	const u32 addr_mask = mem_size - 16;
	u8* const vu_mem = vuRegs[idx].Mem;
	u32 addr = vif.tag.addr;

	// Fast path 1: unmasked contiguous V4-32 (memcpy).
	if (!doMask && upk == 0x0C && skipSize == 0)
	{
		u32 remaining = num * 16;
		while (remaining > 0)
		{
			const u32 offset = addr & addr_mask;
			const u32 piece = std::min(remaining, mem_size - offset);
			std::memcpy(vu_mem + offset, data, piece);
			addr += piece;
			data += piece;
			remaining -= piece;
		}
		vif.tag.addr = addr;
		vif.cl = num % wl;
		vifRegs.num = 0;
		return true;
	}

	// Build stack-local (thread-safe) per-cycle mask vectors when doMask is set.
	v128_t m_data[4], m_keep[4], m_const[4];
	u32 keep_any[4] = {};
	if (doMask)
	{
		const uint ncyc = std::min<uint>(wl, 4);
		for (uint c = 0; c < ncyc; c++)
		{
			u32 md[4], mk[4], mc[4];
			u32 any_k = 0;
			for (uint lane = 0; lane < 4; lane++)
			{
				const uint m = (vifRegs.mask >> (c * 8 + lane * 2)) & 3;
				md[lane] = (m == 0) ? 0xffffffffu : 0u;
				mk[lane] = (m == 3) ? 0xffffffffu : 0u;
				mc[lane] = (m == 1) ? vif.MaskRow._u32[lane] : (m == 2) ? vif.MaskCol._u32[c] : 0u;
				any_k |= mk[lane];
			}
			m_data[c] = wasm_v128_load(md);
			m_keep[c] = wasm_v128_load(mk);
			m_const[c] = wasm_v128_load(mc);
			keep_any[c] = any_k;
		}
	}

	auto run_format = [&](auto&& load_vec) {
		if (!doMask && skipSize == 0)
		{
			u32 rem = num;
			while (rem > 0)
			{
				const u32 off = addr & addr_mask;
				const u32 chunk = std::min<u32>(rem, (mem_size - off) >> 4);
				u8* dst = vu_mem + off;
				for (u32 i = 0; i < chunk; i++, dst += 16, data += vSize)
					wasm_v128_store(dst, load_vec(data));
				addr += chunk * 16;
				rem -= chunk;
			}
		}
		else if (!doMask)
		{
			uint cl = 0;
			for (u32 i = 0; i < num; i++, data += vSize)
			{
				wasm_v128_store(vu_mem + (addr & addr_mask), load_vec(data));
				addr += 16;
				if (++cl >= wl)
				{
					addr += skipSize;
					cl = 0;
				}
			}
		}
		else if (wl == 1 && skipSize == 0)
		{
			const v128_t md0 = m_data[0], mk0 = m_keep[0], mc0 = m_const[0];
			const bool has_keep = keep_any[0] != 0;
			u32 rem = num;
			while (rem > 0)
			{
				const u32 off = addr & addr_mask;
				const u32 chunk = std::min<u32>(rem, (mem_size - off) >> 4);
				u8* dst = vu_mem + off;
				if (has_keep)
				{
					for (u32 i = 0; i < chunk; i++, dst += 16, data += vSize)
					{
						const v128_t v = load_vec(data);
						const v128_t old = wasm_v128_load(dst);
						wasm_v128_store(dst, wasm_v128_or(wasm_v128_or(wasm_v128_and(v, md0), mc0), wasm_v128_and(old, mk0)));
					}
				}
				else
				{
					for (u32 i = 0; i < chunk; i++, dst += 16, data += vSize)
						wasm_v128_store(dst, wasm_v128_or(wasm_v128_and(load_vec(data), md0), mc0));
				}
				addr += chunk * 16;
				rem -= chunk;
			}
		}
		else
		{
			uint cl = 0;
			for (u32 i = 0; i < num; i++, data += vSize)
			{
				const uint c = cl < 3 ? cl : 3;
				u8* const dst = vu_mem + (addr & addr_mask);
				v128_t out = wasm_v128_or(wasm_v128_and(load_vec(data), m_data[c]), m_const[c]);
				if (keep_any[c])
					out = wasm_v128_or(out, wasm_v128_and(wasm_v128_load(dst), m_keep[c]));
				wasm_v128_store(dst, out);
				addr += 16;
				if (++cl >= wl)
				{
					addr += skipSize;
					cl = 0;
				}
			}
		}
	};

	// Specialize the hottest formats so LLVM keeps the load/extend inline with zero switch inside the loop.
	switch ((usn << 4) | upk)
	{
		case 0x00: case 0x10: // S-32
			run_format([](const u8* s) { return wasm_v128_load32_splat(s); });
			break;
		case 0x02: // S-8 signed
			run_format([](const u8* s) { return wasm_i32x4_splat(static_cast<s32>(static_cast<s8>(*s))); });
			break;
		case 0x12: // S-8 unsigned (hot in Silent Hill 2)
			run_format([](const u8* s) { return wasm_i32x4_splat(static_cast<u32>(*s)); });
			break;
		case 0x05: // V2-16 signed (hot in SotC)
			run_format([](const u8* s) {
				const v128_t ext = wasm_i32x4_extend_low_i16x8(wasm_v128_load32_zero(s));
				return wasm_i64x2_shuffle(ext, ext, 0, 0);
			});
			break;
		case 0x15: // V2-16 unsigned
			run_format([](const u8* s) {
				const v128_t ext = wasm_u32x4_extend_low_u16x8(wasm_v128_load32_zero(s));
				return wasm_i64x2_shuffle(ext, ext, 0, 0);
			});
			break;
		case 0x04: case 0x14: // V2-32
			run_format([](const u8* s) { return wasm_v128_load64_splat(s); });
			break;
		case 0x08: case 0x18: // V3-32
		case 0x0C: case 0x1C: // V4-32
			run_format([](const u8* s) { return wasm_v128_load(s); });
			break;
		case 0x09: case 0x0D: // V3-16 / V4-16 signed
			run_format([](const u8* s) { return wasm_i32x4_extend_low_i16x8(wasm_v128_load64_zero(s)); });
			break;
		case 0x19: case 0x1D: // V3-16 / V4-16 unsigned
			run_format([](const u8* s) { return wasm_u32x4_extend_low_u16x8(wasm_v128_load64_zero(s)); });
			break;
		case 0x0A: case 0x0E: // V3-8 / V4-8 signed
			run_format([](const u8* s) {
				return wasm_i32x4_extend_low_i16x8(wasm_i16x8_extend_low_i8x16(wasm_v128_load32_zero(s)));
			});
			break;
		case 0x1A: case 0x1E: // V3-8 / V4-8 unsigned
			run_format([](const u8* s) {
				return wasm_u32x4_extend_low_u16x8(wasm_u16x8_extend_low_u8x16(wasm_v128_load32_zero(s)));
			});
			break;
		default:
			run_format([upk, usn](const u8* s) { return wasmUnpackLoadVec(upk, usn, s); });
			break;
	}

	vif.tag.addr = addr;
	vif.cl = num % wl;
	vifRegs.num = 0;
	return true;
}
#endif

// size - size of the packet fragment incoming from DMAC.
template <int idx, bool doMode, bool isFill>
__ri void _nVifUnpackLoop(const u8* data)
{

	vifStruct& vif = MTVU_VifX;
	VIFregisters& vifRegs = MTVU_VifXRegs;

	// skipSize used for skipping writes only
	const int skipSize = (vifRegs.cycle.cl - vifRegs.cycle.wl) * 16;

	//DevCon.WriteLn("[%d][%d][%d][num=%d][upk=%d][cl=%d][bl=%d][skip=%d]", isFill, doMask, doMode, vifRegs.num, upkNum, vif.cl, blockSize, skipSize);

#ifdef ARCH_WASM
	if constexpr (!doMode && !isFill)
	{
		if (wasmVifUnpackFast<idx>(vif, vifRegs, data, skipSize))
			return;
	}
#endif

	if (!doMode && (vif.cmd & 0x10))
		setMasks(vif, vifRegs);

	const int usn    = !!vif.usn;
	const int upkNum = vif.cmd & 0x1f;
	const u8& vSize  = nVifT[upkNum & 0x0f];
	//uint vl = vif.cmd & 0x03;
	//uint vn = (vif.cmd >> 2) & 0x3;
	//uint vSize = ((32 >> vl) * (vn+1)) / 8;		// size of data (in bytes) used for each write cycle

	const nVifCall* fnbase = &nVifUpk[((usn * 2 * 16) + upkNum) * (4 * 1)];
	const UNPACKFUNCTYPE ft = VIFfuncTable[idx][doMode ? vifRegs.mode : 0][((usn * 2 * 16) + upkNum)];

	pxAssume(vif.cl == 0);
	//pxAssume (vifRegs.cycle.wl > 0);

	do
	{
		u8* dest = getVUptr(idx, vif.tag.addr);

		if (doMode || !newVifUnpackJIT)
		{
			//if (1) {
			ft(dest, data);
		}
		else
		{
			//DevCon.WriteLn("SSE Unpack!");
			uint cl3 = std::min(vif.cl, 3);
			fnbase[cl3](dest, data);
		}

		vif.tag.addr += 16;
		--vifRegs.num;
		++vif.cl;

		if (isFill)
		{
			//DevCon.WriteLn("isFill!");
			if (vif.cl <= vifRegs.cycle.cl)
				data += vSize;
			else if (vif.cl == vifRegs.cycle.wl)
				vif.cl = 0;
		}
		else
		{
			data += vSize;

			if (vif.cl >= vifRegs.cycle.wl)
			{
				vif.tag.addr += skipSize;
				vif.cl = 0;
			}
		}
	} while (vifRegs.num);
}

__fi void _nVifUnpack(int idx, const u8* data, uint mode, bool isFill)
{
	UnpackLoopTable[idx][!!mode][isFill](data);
}
