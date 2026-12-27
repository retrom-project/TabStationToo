// SPDX-FileCopyrightText: 2002-2026 PCSX2 Dev Team
// SPDX-License-Identifier: GPL-3.0+

#include "pcsx2/Cache.h"
#include "pcsx2/Config.h"
#include "pcsx2/Memory.h"
#include "pcsx2/R5900.h"
#include "pcsx2/R5900OpcodeTables.h"
#include "pcsx2/SaveState.h"
#include "pcsx2/vtlb.h"

#include <gtest/gtest.h>

#include <array>
#include <cstring>

using namespace R5900::Interpreter::OpcodeImpl;

namespace
{
	constexpr u32 EncodeIType(u32 op, u32 rs, u32 rt, s16 imm)
	{
		return ((op & 0x3Fu) << 26) | ((rs & 0x1Fu) << 21) | ((rt & 0x1Fu) << 16) |
			   static_cast<u32>(static_cast<u16>(imm));
	}

	constexpr u32 OP_BEQ = 0x04;
	constexpr u32 OP_ADDIU = 0x09;
	constexpr u32 OP_LH = 0x21;
	constexpr u32 OP_LW = 0x23;
	constexpr u32 OP_LHU = 0x25;
	constexpr u32 OP_LWU = 0x27;
	constexpr u32 OP_SH = 0x29;
	constexpr u32 OP_SW = 0x2B;
	constexpr u32 OP_LWC1 = 0x31;
	constexpr u32 OP_LD = 0x37;
	constexpr u32 OP_SWC1 = 0x39;
	constexpr u32 OP_SD = 0x3F;

	// Byte-backed custom VTLB handler that verifies 16/32/64-bit callbacks never receive misaligned addresses.
	struct TestHandlerState
	{
		std::array<u8, 4096> mem = {};
		u32 misaligned_wide_calls = 0;
		u32 read8_calls = 0;
		u32 write8_calls = 0;
	};
	TestHandlerState g_test_handler;

	mem8_t TestHandlerRead8(u32 addr)
	{
		g_test_handler.read8_calls++;
		return g_test_handler.mem[addr & 0xFFFu];
	}
	mem16_t TestHandlerRead16(u32 addr)
	{
		if (addr & 1u)
			g_test_handler.misaligned_wide_calls++;
		mem16_t v = 0;
		std::memcpy(&v, &g_test_handler.mem[addr & 0xFFEu], sizeof(v));
		return v;
	}
	mem32_t TestHandlerRead32(u32 addr)
	{
		if (addr & 3u)
			g_test_handler.misaligned_wide_calls++;
		mem32_t v = 0;
		std::memcpy(&v, &g_test_handler.mem[addr & 0xFFCu], sizeof(v));
		return v;
	}
	mem64_t TestHandlerRead64(u32 addr)
	{
		if (addr & 7u)
			g_test_handler.misaligned_wide_calls++;
		mem64_t v = 0;
		std::memcpy(&v, &g_test_handler.mem[addr & 0xFF8u], sizeof(v));
		return v;
	}
	RETURNS_R128 TestHandlerRead128(u32 addr)
	{
		return r128_zero();
	}
	void TestHandlerWrite8(u32 addr, mem8_t data)
	{
		g_test_handler.write8_calls++;
		g_test_handler.mem[addr & 0xFFFu] = data;
	}
	void TestHandlerWrite16(u32 addr, mem16_t data)
	{
		if (addr & 1u)
			g_test_handler.misaligned_wide_calls++;
		std::memcpy(&g_test_handler.mem[addr & 0xFFEu], &data, sizeof(data));
	}
	void TestHandlerWrite32(u32 addr, mem32_t data)
	{
		if (addr & 3u)
			g_test_handler.misaligned_wide_calls++;
		std::memcpy(&g_test_handler.mem[addr & 0xFFCu], &data, sizeof(data));
	}
	void TestHandlerWrite64(u32 addr, mem64_t data)
	{
		if (addr & 7u)
			g_test_handler.misaligned_wide_calls++;
		std::memcpy(&g_test_handler.mem[addr & 0xFF8u], &data, sizeof(data));
	}
	void TAKES_R128 TestHandlerWrite128(u32 addr, r128 data)
	{
	}

	class EECompatTest : public ::testing::Test
	{
	protected:
		static void SetUpTestSuite()
		{
			ASSERT_TRUE(SysMemory::Allocate());
		}

		static void TearDownTestSuite()
		{
			SysMemory::Release();
		}

		void SetUp() override
		{
			std::memset(eeMem->Main, 0, Ps2MemSize::ExposedRam);
			std::memset(&cpuRegs, 0, sizeof(cpuRegs));
			std::memset(&fpuRegs, 0, sizeof(fpuRegs));
			std::memset(&tlb, 0, sizeof(tlb));
			std::memset(&cachedTlbs, 0, sizeof(cachedTlbs));

			Cpu = &intCpu;
			EmuConfig.Cpu.Recompiler.EnableEE = false;
			EmuConfig.Cpu.Recompiler.EnableEECache = false;
			EmuConfig.Speedhacks.WaitLoop = false;
			EmuConfig.Speedhacks.EECycleRate = 0;

			resetCache();
			ResetAutoEECache();
			vtlb_Init();
			vtlb_MapBlock(eeMem->Main, 0x00000000, Ps2MemSize::ExposedRam);
			vtlb_VMap(0x00000000, 0x00000000, Ps2MemSize::ExposedRam);
			vtlb_VMap(0x20000000, 0x00000000, Ps2MemSize::ExposedRam);
			vtlb_VMap(0x30000000, 0x00000000, Ps2MemSize::ExposedRam);

			// Enable EE Data Cache bit (bit 16 = DCE) in CP0 Config, matching booted PS2 state.
			cpuRegs.CP0.n.Config = 0x10440;
			cpuRegs.nextEventCycle = 1'000'000;
		}

		void EnableCachedMainRamTlb()
		{
			std::memset(&cachedTlbs, 0, sizeof(cachedTlbs));
			cachedTlbs.PFN0s[0] = 0x00000000u;
			cachedTlbs.PFN1s[0] = 0x01000000u;
			cachedTlbs.PageMasks[0] = 0x00FFFFFFu;
			cachedTlbs.CacheEnabled0[0] = ~0;
			cachedTlbs.CacheEnabled1[0] = ~0;
			cachedTlbs.count = 1;
		}
	};
} // namespace

TEST_F(EECompatTest, UnalignedGprAndFpuLoadsAndStores)
{
	// Populate a known byte pattern in main RAM.
	const u32 base = 0x00020000u;
	for (u32 i = 0; i < 64; ++i)
		eeMem->Main[base + i] = static_cast<u8>(0x80u + i);

	// Unaligned LH / LHU (offset +1): bytes [0x81, 0x82] -> 0x8281 (negative s16).
	cpuRegs.GPR.r[4].UD[0] = base + 1;
	cpuRegs.code = EncodeIType(OP_LH, 4, 5, 0);
	LH();
	EXPECT_EQ(cpuRegs.GPR.r[5].UD[0], 0xFFFFFFFFFFFF8281ULL);

	cpuRegs.code = EncodeIType(OP_LHU, 4, 6, 0);
	LHU();
	EXPECT_EQ(cpuRegs.GPR.r[6].UD[0], 0x0000000000008281ULL);

	// Unaligned LW / LWU (offsets +1, +2, +3):
	for (u32 off : {1u, 2u, 3u})
	{
		u32 expected = 0;
		std::memcpy(&expected, &eeMem->Main[base + off], sizeof(expected));

		cpuRegs.GPR.r[4].UD[0] = base + off;
		cpuRegs.code = EncodeIType(OP_LW, 4, 7, 0);
		LW();
		EXPECT_EQ(cpuRegs.GPR.r[7].SD[0], static_cast<s64>(static_cast<s32>(expected)));

		cpuRegs.code = EncodeIType(OP_LWU, 4, 8, 0);
		LWU();
		EXPECT_EQ(cpuRegs.GPR.r[8].UD[0], static_cast<u64>(expected));
	}

	// Unaligned LD (offsets +1..+7):
	for (u32 off = 1; off <= 7; ++off)
	{
		u64 expected = 0;
		std::memcpy(&expected, &eeMem->Main[base + off], sizeof(expected));

		cpuRegs.GPR.r[4].UD[0] = base + off;
		cpuRegs.code = EncodeIType(OP_LD, 4, 9, 0);
		LD();
		EXPECT_EQ(cpuRegs.GPR.r[9].UD[0], expected);
	}

	// Unaligned LWC1 / SWC1:
	const u32 fpu_addr = base + 0x12u; // mod 4 == 2
	u32 expected_f = 0;
	std::memcpy(&expected_f, &eeMem->Main[fpu_addr], sizeof(expected_f));
	cpuRegs.GPR.r[4].UD[0] = fpu_addr;
	cpuRegs.code = EncodeIType(OP_LWC1, 4, 3, 0);
	LWC1();
	EXPECT_EQ(fpuRegs.fpr[3].UL, expected_f);

	const u32 fpu_dst = base + 0x26u; // mod 4 == 2
	fpuRegs.fpr[4].UL = 0x3F801234u;
	cpuRegs.GPR.r[4].UD[0] = fpu_dst;
	cpuRegs.code = EncodeIType(OP_SWC1, 4, 4, 0);
	SWC1();
	u32 stored_f = 0;
	std::memcpy(&stored_f, &eeMem->Main[fpu_dst], sizeof(stored_f));
	EXPECT_EQ(stored_f, 0x3F801234u);

	// Unaligned SH / SW / SD:
	const u32 dst = 0x00021000u;
	cpuRegs.GPR.r[4].UD[0] = dst + 1;
	cpuRegs.GPR.r[10].UD[0] = 0xBEEFu;
	cpuRegs.code = EncodeIType(OP_SH, 4, 10, 0);
	SH();
	u16 sh_read = 0;
	std::memcpy(&sh_read, &eeMem->Main[dst + 1], sizeof(sh_read));
	EXPECT_EQ(sh_read, 0xBEEFu);

	cpuRegs.GPR.r[4].UD[0] = dst + 6;
	cpuRegs.GPR.r[10].UD[0] = 0xCAFEBABEu;
	cpuRegs.code = EncodeIType(OP_SW, 4, 10, 0);
	SW();
	u32 sw_read = 0;
	std::memcpy(&sw_read, &eeMem->Main[dst + 6], sizeof(sw_read));
	EXPECT_EQ(sw_read, 0xCAFEBABEu);

	cpuRegs.GPR.r[4].UD[0] = dst + 0x13u;
	cpuRegs.GPR.r[10].UD[0] = 0x0123456789ABCDEFULL;
	cpuRegs.code = EncodeIType(OP_SD, 4, 10, 0);
	SD();
	u64 sd_read = 0;
	std::memcpy(&sd_read, &eeMem->Main[dst + 0x13u], sizeof(sd_read));
	EXPECT_EQ(sd_read, 0x0123456789ABCDEFULL);
}

TEST_F(EECompatTest, UnalignedPageBoundaryStraddleNonContiguous)
{
	// Map two adjacent virtual 4 KiB pages to non-contiguous physical pages.
	const u32 vpage0 = 0x00100000u;
	const u32 vpage1 = 0x00101000u;
	const u32 ppage0 = 0x00040000u;
	const u32 ppage1 = 0x00090000u;
	vtlb_VMap(vpage0, ppage0, 0x1000u);
	vtlb_VMap(vpage1, ppage1, 0x1000u);

	// Fill sentinel in physical page immediately after ppage0 to prove no overrun.
	std::memset(&eeMem->Main[ppage0 + 0x1000u], 0xCC, 16);

	// Seed bytes across the boundary: end of ppage0 = [0x11, 0x22, 0x33, 0x44], start of ppage1 = [0x55, 0x66, 0x77, 0x88].
	eeMem->Main[ppage0 + 0xFFCu] = 0x11;
	eeMem->Main[ppage0 + 0xFFDu] = 0x22;
	eeMem->Main[ppage0 + 0xFFEu] = 0x33;
	eeMem->Main[ppage0 + 0xFFFu] = 0x44;
	eeMem->Main[ppage1 + 0x000u] = 0x55;
	eeMem->Main[ppage1 + 0x001u] = 0x66;
	eeMem->Main[ppage1 + 0x002u] = 0x77;
	eeMem->Main[ppage1 + 0x003u] = 0x88;

	EXPECT_EQ(vtlb_memRead<mem16_t>(vpage0 + 0xFFFu), 0x5544u);
	EXPECT_EQ(vtlb_memRead<mem32_t>(vpage0 + 0xFFEu), 0x66554433u);
	EXPECT_EQ(vtlb_memRead<mem64_t>(vpage0 + 0xFFCu), 0x8877665544332211ULL);

	// Write a 64-bit value straddling the page boundary and verify both physical frames.
	vtlb_memWrite<mem64_t>(vpage0 + 0xFFDu, 0xAABBCCDDEEFF1234ULL);
	EXPECT_EQ(eeMem->Main[ppage0 + 0xFFDu], 0x34);
	EXPECT_EQ(eeMem->Main[ppage0 + 0xFFEu], 0x12);
	EXPECT_EQ(eeMem->Main[ppage0 + 0xFFFu], 0xFF);
	EXPECT_EQ(eeMem->Main[ppage1 + 0x000u], 0xEE);
	EXPECT_EQ(eeMem->Main[ppage1 + 0x001u], 0xDD);
	EXPECT_EQ(eeMem->Main[ppage1 + 0x002u], 0xCC);
	EXPECT_EQ(eeMem->Main[ppage1 + 0x003u], 0xBB);
	EXPECT_EQ(eeMem->Main[ppage1 + 0x004u], 0xAA);
	EXPECT_EQ(vtlb_memRead<mem64_t>(vpage0 + 0xFFDu), 0xAABBCCDDEEFF1234ULL);

	// Physical page after ppage0 must remain completely untouched.
	for (u32 i = 0; i < 16; ++i)
		EXPECT_EQ(eeMem->Main[ppage0 + 0x1000u + i], 0xCC);
}

TEST_F(EECompatTest, UnalignedLoadInTakenBranchDelaySlot)
{
	// Exact pattern from Berwick Saga:
	//   0x00100000: beq   s0, zero, +3 (target = 0x00100010)
	//   0x00100004: lw    s3, 0(s4)    (delay slot, s4 = 0x00020002 unaligned)
	//   0x00100008: addiu t0, zero, 0x0BAD (not-taken fallthrough; must NOT execute)
	const u32 code_base = 0x00100000u;
	const u32 data_addr = 0x00020002u;
	const u32 expected_word = 0x9ABCDEF0u;

	const u32 insn_beq = EncodeIType(OP_BEQ, 16, 0, 3);
	const u32 insn_lw = EncodeIType(OP_LW, 20, 19, 0);
	const u32 insn_fallthrough = EncodeIType(OP_ADDIU, 0, 8, 0x0BAD);

	std::memcpy(&eeMem->Main[code_base + 0], &insn_beq, 4);
	std::memcpy(&eeMem->Main[code_base + 4], &insn_lw, 4);
	std::memcpy(&eeMem->Main[code_base + 8], &insn_fallthrough, 4);
	std::memcpy(&eeMem->Main[data_addr], &expected_word, 4);

	cpuRegs.pc = code_base;
	cpuRegs.branch = 0;
	cpuRegs.GPR.r[16].UD[0] = 0;          // s0 == 0 -> branch taken
	cpuRegs.GPR.r[20].UD[0] = data_addr;  // s4 -> unaligned mod 4 == 2
	cpuRegs.GPR.r[19].UD[0] = 0x11111111; // s3 sentinel
	cpuRegs.GPR.r[8].UD[0] = 0;           // t0 sentinel

	Cpu->Step();

	EXPECT_EQ(cpuRegs.pc, code_base + 0x10u);
	EXPECT_EQ(cpuRegs.branch, 0);
	EXPECT_EQ(cpuRegs.GPR.r[19].SD[0], static_cast<s64>(static_cast<s32>(expected_word)));
	EXPECT_EQ(cpuRegs.GPR.r[8].UL[0], 0u);
}

TEST_F(EECompatTest, UnalignedAndLineStraddlingUnderActiveEECache)
{
	EnableCachedMainRamTlb();
	EmuConfig.Cpu.Recompiler.EnableEECache = true;

	// Seed backing RAM with a recognizable pattern.
	const u32 base = 0x00030000u;
	for (u32 i = 0; i < 0x1040u; ++i)
		eeMem->Main[base + i] = static_cast<u8>((i * 7u + 3u) & 0xFFu);

	// 1. Unaligned write within a single 64-byte cache line must NOT mask down to aligned offset.
	vtlb_memWrite<mem32_t>(base + 0x02u, 0x11223344u);
	EXPECT_EQ(vtlb_memRead<mem32_t>(base + 0x02u), 0x11223344u);
	EXPECT_EQ(vtlb_memRead<mem16_t>(base + 0x00u), static_cast<u16>(eeMem->Main[base] | (eeMem->Main[base + 1] << 8)));

	// 2. Unaligned writes straddling a 64-byte cache-line boundary (0x3E..0x41, 0x7D..0x84).
	vtlb_memWrite<mem32_t>(base + 0x3Eu, 0xDEADBEEFu);
	EXPECT_EQ(vtlb_memRead<mem32_t>(base + 0x3Eu), 0xDEADBEEFu);

	vtlb_memWrite<mem64_t>(base + 0x7Du, 0x1020304050607080ULL);
	EXPECT_EQ(vtlb_memRead<mem64_t>(base + 0x7Du), 0x1020304050607080ULL);

	// 3. Unaligned write straddling a 4 KiB page boundary while DCache is active.
	vtlb_memWrite<mem32_t>(base + 0xFFEu, 0xA1B2C3D4u);
	EXPECT_EQ(vtlb_memRead<mem32_t>(base + 0xFFEu), 0xA1B2C3D4u);

	// Backing RAM must still hold old values before writeback (proving writes lived in DCache).
	u32 backing_before = 0;
	std::memcpy(&backing_before, &eeMem->Main[base + 0x3Eu], 4);
	EXPECT_NE(backing_before, 0xDEADBEEFu);

	// After writeback, backing RAM must match every written unaligned value exactly.
	writebackCache();
	u32 backing_in_line = 0, backing_line_cross = 0, backing_page_cross = 0;
	u64 backing_line_cross64 = 0;
	std::memcpy(&backing_in_line, &eeMem->Main[base + 0x02u], 4);
	std::memcpy(&backing_line_cross, &eeMem->Main[base + 0x3Eu], 4);
	std::memcpy(&backing_line_cross64, &eeMem->Main[base + 0x7Du], 8);
	std::memcpy(&backing_page_cross, &eeMem->Main[base + 0xFFEu], 4);
	EXPECT_EQ(backing_in_line, 0x11223344u);
	EXPECT_EQ(backing_line_cross, 0xDEADBEEFu);
	EXPECT_EQ(backing_line_cross64, 0x1020304050607080ULL);
	EXPECT_EQ(backing_page_cross, 0xA1B2C3D4u);
}

TEST_F(EECompatTest, UnalignedVtlbHandlerByteSplitsSafely)
{
	g_test_handler = {};
	for (u32 i = 0; i < 64; ++i)
		g_test_handler.mem[i] = static_cast<u8>(0x20u + i);

	const vtlbHandler h = vtlb_RegisterHandler(
		TestHandlerRead8, TestHandlerRead16, TestHandlerRead32, TestHandlerRead64, TestHandlerRead128,
		TestHandlerWrite8, TestHandlerWrite16, TestHandlerWrite32, TestHandlerWrite64, TestHandlerWrite128);
	vtlb_MapHandler(h, 0x15000000u, 0x1000u);
	vtlb_VMap(0x15000000u, 0x15000000u, 0x1000u);

	EXPECT_EQ(vtlb_memRead<mem32_t>(0x15000002u), 0x25242322u);
	vtlb_memWrite<mem32_t>(0x15000006u, 0x89ABCDEFu);
	EXPECT_EQ(vtlb_memRead<mem32_t>(0x15000006u), 0x89ABCDEFu);
	vtlb_memWrite<mem64_t>(0x15000013u, 0x0F1E2D3C4B5A6978ULL);
	EXPECT_EQ(vtlb_memRead<mem64_t>(0x15000013u), 0x0F1E2D3C4B5A6978ULL);

	EXPECT_EQ(g_test_handler.misaligned_wide_calls, 0u);
	EXPECT_GT(g_test_handler.read8_calls, 0u);
	EXPECT_GT(g_test_handler.write8_calls, 0u);
}

TEST_F(EECompatTest, CheckCacheSimdFourLanesPfn0AndPfn1)
{
	// Populate 5 entries so entries 0..3 execute in the 4-wide SIMD loop and entry 4 in the scalar tail.
	std::memset(&cachedTlbs, 0, sizeof(cachedTlbs));

	// Lane 0: PFN0 > PFN1 (catches the upstream cmp0 typo using pfn1_vec + mask_vec instead of pfn0_vec + mask_vec).
	cachedTlbs.PFN0s[0] = 0x00400000u;
	cachedTlbs.PFN1s[0] = 0x00300000u;
	cachedTlbs.PageMasks[0] = 0x0000FFFFu;
	cachedTlbs.CacheEnabled0[0] = ~0;
	cachedTlbs.CacheEnabled1[0] = 0;

	// Lane 1: PFN1 cached only (catches GSVector4i::load(addr) leaving lanes 1..3 as 0).
	cachedTlbs.PFN0s[1] = 0x00500000u;
	cachedTlbs.PFN1s[1] = 0x00600000u;
	cachedTlbs.PageMasks[1] = 0x0000FFFFu;
	cachedTlbs.CacheEnabled0[1] = 0;
	cachedTlbs.CacheEnabled1[1] = ~0;

	// Lane 2: PFN0 == 0x00000000 (with old load(addr) leaving lane 2 = 0, uncached 0x20xxxxxx falsely matched!).
	cachedTlbs.PFN0s[2] = 0x00000000u;
	cachedTlbs.PFN1s[2] = 0x00700000u;
	cachedTlbs.PageMasks[2] = 0x0000FFFFu;
	cachedTlbs.CacheEnabled0[2] = ~0;
	cachedTlbs.CacheEnabled1[2] = 0;

	// Lane 3: PFN0 cached in lane 3.
	cachedTlbs.PFN0s[3] = 0x00800000u;
	cachedTlbs.PFN1s[3] = 0x00900000u;
	cachedTlbs.PageMasks[3] = 0x0000FFFFu;
	cachedTlbs.CacheEnabled0[3] = ~0;
	cachedTlbs.CacheEnabled1[3] = ~0;

	// Lane 4 (scalar tail):
	cachedTlbs.PFN0s[4] = 0x00A00000u;
	cachedTlbs.PFN1s[4] = 0x00B00000u;
	cachedTlbs.PageMasks[4] = 0x0000FFFFu;
	cachedTlbs.CacheEnabled0[4] = ~0;
	cachedTlbs.CacheEnabled1[4] = 0;
	cachedTlbs.count = 5;

	EXPECT_TRUE(vtlb_CheckCache(0x00401234u));  // lane 0 PFN0 (would fail with pfn1_vec typo!)
	EXPECT_FALSE(vtlb_CheckCache(0x00301234u)); // lane 0 PFN1 disabled
	EXPECT_TRUE(vtlb_CheckCache(0x00601234u));  // lane 1 PFN1
	EXPECT_FALSE(vtlb_CheckCache(0x00501234u)); // lane 1 PFN0 disabled
	EXPECT_TRUE(vtlb_CheckCache(0x00001234u));  // lane 2 PFN0
	EXPECT_FALSE(vtlb_CheckCache(0x20123456u)); // uncached mirror MUST be false (would fail with load(addr)!)
	EXPECT_FALSE(vtlb_CheckCache(0x30123456u)); // UCAB mirror MUST be false
	EXPECT_FALSE(vtlb_CheckCache(0x80001234u)); // high-bit kseg0 MUST be false
	EXPECT_TRUE(vtlb_CheckCache(0x00801234u));  // lane 3 PFN0
	EXPECT_TRUE(vtlb_CheckCache(0x00901234u));  // lane 3 PFN1
	EXPECT_TRUE(vtlb_CheckCache(0x00A01234u));  // lane 4 scalar tail
	EXPECT_FALSE(vtlb_CheckCache(0x00B01234u)); // lane 4 PFN1 disabled
}

TEST_F(EECompatTest, AutoEECacheDoesNotTriggerOnNormalOrHeapWrites)
{
	EnableCachedMainRamTlb();
	cpuRegs.GPR.n.sp.UL[0] = 0x01FFF000u;

	// Normal cached stack write.
	vtlb_memWrite<mem32_t>(0x01FFEF80u, 0x12345678u);
	EXPECT_FALSE(IsAutoEECacheEnabled());

	// Uncached & UCAB heap DMA writes far from $sp.
	vtlb_memWrite<mem32_t>(0x20400000u, 0xAABBCCDDu);
	vtlb_memWrite<mem32_t>(0x30500000u, 0xEEFF0011u);
	EXPECT_FALSE(IsAutoEECacheEnabled());

	// Uncached write near $sp while CP0 DCache is disabled (DCE == 0).
	cpuRegs.CP0.n.Config = 0x440u;
	vtlb_memWrite<mem32_t>(0x21FFEFC0u, 0x11111111u);
	EXPECT_FALSE(IsAutoEECacheEnabled());
	cpuRegs.CP0.n.Config = 0x10440u;

	// Uncached write near an uncached $sp (no cached-vs-uncached hazard).
	cpuRegs.GPR.n.sp.UL[0] = 0x21FFF000u;
	vtlb_memWrite<mem32_t>(0x21FFEFC0u, 0x22222222u);
	EXPECT_FALSE(IsAutoEECacheEnabled());
}

TEST_F(EECompatTest, AutoEECacheTriggersOnUncachedStackHazardAndResetsCleanly)
{
	EnableCachedMainRamTlb();
	cpuRegs.GPR.n.sp.UL[0] = 0x01FFF000u;
	ASSERT_FALSE(IsAutoEECacheEnabled());

	// Step 1: Uncached store to sp - 0x40 (Idea Factory sceSifCallRpc hazard pattern).
	vtlb_memWrite<mem32_t>(0x21FFEFC0u, 0x11223344u);
	vtlb_memWrite<mem32_t>(0x21FFEFC4u, 0x55667788u);
	EXPECT_TRUE(IsAutoEECacheEnabled());

	// Step 2: Subsequent cached stack prologue writes to sp - 0x40 must stay in DCache and NOT clobber eeMem->Main.
	vtlb_memWrite<mem32_t>(0x01FFEFC0u, 0xAAAAAAAAu);
	vtlb_memWrite<mem32_t>(0x01FFEFC4u, 0xBBBBBBBBu);

	EXPECT_EQ(vtlb_memRead<mem32_t>(0x01FFEFC0u), 0xAAAAAAAAu);
	EXPECT_EQ(vtlb_memRead<mem32_t>(0x01FFEFC4u), 0xBBBBBBBBu);
	EXPECT_EQ(vtlb_memRead<mem32_t>(0x21FFEFC0u), 0x11223344u);
	EXPECT_EQ(vtlb_memRead<mem32_t>(0x21FFEFC4u), 0x55667788u);

	u32 backing0 = 0, backing1 = 0;
	std::memcpy(&backing0, &eeMem->Main[0x01FFEFC0u], 4);
	std::memcpy(&backing1, &eeMem->Main[0x01FFEFC4u], 4);
	EXPECT_EQ(backing0, 0x11223344u);
	EXPECT_EQ(backing1, 0x55667788u);

	// Step 3: Reset cleans up auto-DCache state so it never leaks across games.
	ResetAutoEECache();
	resetCache();
	EXPECT_FALSE(IsAutoEECacheEnabled());

	// Step 4: UCAB (0x30000000) store targeting active cached stack also triggers auto-DCache.
	vtlb_memWrite<mem32_t>(0x31FFEFC0u, 0x99887766u);
	EXPECT_TRUE(IsAutoEECacheEnabled());

	// Reset again via ResetAutoEECache().
	ResetAutoEECache();
	resetCache();
	EXPECT_FALSE(IsAutoEECacheEnabled());
}

TEST_F(EECompatTest, AutoEECacheSavestateRoundTripPreservesDirtyCacheAndFlag)
{
	EnableCachedMainRamTlb();
	cpuRegs.GPR.n.sp.UL[0] = 0x01FFF000u;

	// Trigger auto-DCache and create a dirty cache line that diverges from backing RAM.
	vtlb_memWrite<mem32_t>(0x21FFEFC0u, 0x11223344u);
	ASSERT_TRUE(IsAutoEECacheEnabled());
	vtlb_memWrite<mem32_t>(0x01FFEFC0u, 0xCAFE1234u);
	ASSERT_EQ(vtlb_memRead<mem32_t>(0x01FFEFC0u), 0xCAFE1234u);
	ASSERT_EQ(vtlb_memRead<mem32_t>(0x21FFEFC0u), 0x11223344u);

	// Serialize cache state.
	SaveStateBase::VmStateBuffer buf;
	memSavingState writer(buf);
	FreezeCacheState(writer);
	ASSERT_TRUE(writer.IsOkay());
	ASSERT_GT(buf.size(), 0u);

	// Simulate fresh process state: empty cache and auto-DCache disabled.
	resetCache();
	ResetAutoEECache();
	ASSERT_FALSE(IsAutoEECacheEnabled());
	ASSERT_EQ(vtlb_memRead<mem32_t>(0x01FFEFC0u), 0x11223344u);

	// Restore cache state and verify both dirty cache contents and auto-DCache flag return intact.
	ASSERT_TRUE(UnfreezeCacheState(buf.data(), buf.size()));
	EXPECT_TRUE(IsAutoEECacheEnabled());
	EXPECT_EQ(vtlb_memRead<mem32_t>(0x01FFEFC0u), 0xCAFE1234u);
	EXPECT_EQ(vtlb_memRead<mem32_t>(0x21FFEFC0u), 0x11223344u);

	// Writeback must flush restored dirty line to current eeMem->Main backing store cleanly.
	writebackCache();
	u32 backing = 0;
	std::memcpy(&backing, &eeMem->Main[0x01FFEFC0u], 4);
	EXPECT_EQ(backing, 0xCAFE1234u);
}
