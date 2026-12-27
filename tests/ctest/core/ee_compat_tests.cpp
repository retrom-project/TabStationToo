// SPDX-FileCopyrightText: 2002-2026 PCSX2 Dev Team
// SPDX-License-Identifier: GPL-3.0+

#include "pcsx2/Cache.h"
#include "pcsx2/Config.h"
#include "pcsx2/Memory.h"
#include "pcsx2/R5900.h"
#include "pcsx2/R5900OpcodeTables.h"
#include "pcsx2/SaveState.h"
#include "pcsx2/vtlb.h"

#ifdef ARCH_WASM
#include "pcsx2/wasm/CodeWrites.h"
#include "pcsx2/wasm/EEJit.h"
#include "pcsx2/wasm/JitHeat.h"
#endif

#include <gtest/gtest.h>

#include <array>
#include <cstring>
#include <functional>

using namespace R5900::Interpreter::OpcodeImpl;

namespace
{
	constexpr u32 EncodeIType(u32 op, u32 rs, u32 rt, s16 imm)
	{
		return ((op & 0x3Fu) << 26) | ((rs & 0x1Fu) << 21) | ((rt & 0x1Fu) << 16) |
			   static_cast<u32>(static_cast<u16>(imm));
	}

	constexpr u32 EncodeJType(u32 op, u32 target)
	{
		return ((op & 0x3Fu) << 26) | ((target >> 2) & 0x03FFFFFFu);
	}

	constexpr u32 OP_J = 0x02;
	constexpr u32 OP_BEQ = 0x04;
	constexpr u32 OP_ADDIU = 0x09;
	constexpr u32 OP_COP0 = 0x10;
	constexpr u32 OP_LH = 0x21;
	constexpr u32 OP_LW = 0x23;
	constexpr u32 OP_LHU = 0x25;
	constexpr u32 OP_LWU = 0x27;
	constexpr u32 OP_SH = 0x29;
	constexpr u32 OP_SW = 0x2B;
	constexpr u32 OP_SDL = 0x2C;
	constexpr u32 OP_SDR = 0x2D;
	constexpr u32 OP_LWC1 = 0x31;
	constexpr u32 OP_LD = 0x37;
	constexpr u32 OP_SWC1 = 0x39;
	constexpr u32 OP_SD = 0x3F;

	constexpr u32 kCacheHeaderSize = 12u;
	constexpr u32 kCacheEntrySize = 76u;
	constexpr u32 kCacheFlagDirty = 0x40u;
	constexpr u32 kCacheFlagValid = 0x20u;
	constexpr u32 kCacheFlagValidPfn = 0x800u;

	struct TestFaultHandlerState
	{
		u32 read8_calls = 0;
		u32 write8_calls = 0;
		u32 fault_pc = 0x80000000u;
	};
	TestFaultHandlerState g_fault_handler;

	mem8_t FaultHandlerRead8(u32 addr)
	{
		g_fault_handler.read8_calls++;
		cpuRegs.pc = g_fault_handler.fault_pc;
		return 0;
	}
	mem16_t FaultHandlerRead16(u32 addr) { return 0; }
	mem32_t FaultHandlerRead32(u32 addr) { return 0; }
	mem64_t FaultHandlerRead64(u32 addr) { return 0; }
	RETURNS_R128 FaultHandlerRead128(u32 addr) { return r128_zero(); }
	void FaultHandlerWrite8(u32 addr, mem8_t data)
	{
		g_fault_handler.write8_calls++;
		cpuRegs.pc = g_fault_handler.fault_pc;
	}
	void FaultHandlerWrite16(u32 addr, mem16_t data) {}
	void FaultHandlerWrite32(u32 addr, mem32_t data) {}
	void FaultHandlerWrite64(u32 addr, mem64_t data) {}
	void TAKES_R128 FaultHandlerWrite128(u32 addr, r128 data) {}

#ifdef ARCH_WASM
	std::function<void(u32, u32)> g_jit_ctrl_write32;
	u32 g_exit_execution_calls = 0;
	R5900cpu g_wrapped_cpu = {};

	mem8_t JitCtrlRead8(u32 addr) { return 0; }
	mem16_t JitCtrlRead16(u32 addr) { return 0; }
	mem32_t JitCtrlRead32(u32 addr) { return 0; }
	mem64_t JitCtrlRead64(u32 addr) { return 0; }
	RETURNS_R128 JitCtrlRead128(u32 addr) { return r128_zero(); }
	void JitCtrlWrite8(u32 addr, mem8_t data) {}
	void JitCtrlWrite16(u32 addr, mem16_t data) {}
	void JitCtrlWrite32(u32 addr, mem32_t data)
	{
		if (g_jit_ctrl_write32)
			g_jit_ctrl_write32(addr, data);
	}
	void JitCtrlWrite64(u32 addr, mem64_t data) {}
	void TAKES_R128 JitCtrlWrite128(u32 addr, r128 data) {}

	void WrappedExitExecution()
	{
		g_exit_execution_calls++;
		intCpu.ExitExecution();
	}

	struct ScopedEEJitTestConfig
	{
		int saved_mode = EEJit::g_mode;
		bool saved_bg = EEJit::g_background;
		bool saved_ahead = EEJit::g_ahead;
		bool saved_spin = EEJit::g_spin;
		bool saved_link = EEJit::g_link;
		JitHeat::Policy saved_heat = JitHeat::ee;
		u64 saved_budget = JitHeat::budget_ns;
		R5900cpu* saved_cpu = Cpu;
		bool saved_event_active = eeEventTestIsActive;

		ScopedEEJitTestConfig(int mode = 1)
		{
			EEJit::g_mode = mode;
			EEJit::g_background = false;
			EEJit::g_ahead = false;
			EEJit::g_spin = false;
			EEJit::g_link = true;
			JitHeat::ee.threshold = 1;
			JitHeat::ee.neighbour = 0;
			JitHeat::ee.batch = 1;
			JitHeat::budget_ns = 0;
			g_jit_ctrl_write32 = nullptr;
			g_exit_execution_calls = 0;
			eeEventTestIsActive = false;
			CodeWrites::NoteAll();
			EEJit::RequestFlush();
		}

		~ScopedEEJitTestConfig()
		{
			g_jit_ctrl_write32 = nullptr;
			eeEventTestIsActive = saved_event_active;
			Cpu = saved_cpu;
			EEJit::SetExecuting(false);
			EEJit::RequestFlush();
			CodeWrites::NoteAll();
			EEJit::g_mode = saved_mode;
			EEJit::g_background = saved_bg;
			EEJit::g_ahead = saved_ahead;
			EEJit::g_spin = saved_spin;
			EEJit::g_link = saved_link;
			JitHeat::ee = saved_heat;
			JitHeat::budget_ns = saved_budget;
		}
	};
#endif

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

TEST_F(EECompatTest, UnfreezeCacheStateRejectsMalformedEntriesAndResetsCleanly)
{
	EnableCachedMainRamTlb();
	cpuRegs.GPR.n.sp.UL[0] = 0x01FFF000u;

	// Build a valid serialized cache state containing one dirty main-RAM line.
	vtlb_memWrite<mem32_t>(0x21FFEFC0u, 0x11223344u);
	ASSERT_TRUE(IsAutoEECacheEnabled());
	vtlb_memWrite<mem32_t>(0x01FFEFC0u, 0xCAFE1234u);

	SaveStateBase::VmStateBuffer valid_buf;
	memSavingState writer(valid_buf);
	FreezeCacheState(writer);
	ASSERT_TRUE(writer.IsOkay());
	ASSERT_EQ(valid_buf.size(), kCacheHeaderSize + 128u * kCacheEntrySize);

	// Locate the serialized dirty entry.
	size_t dirty_entry_off = 0;
	for (size_t i = 0; i < 128u; ++i)
	{
		const size_t off = kCacheHeaderSize + i * kCacheEntrySize;
		const u8 region = valid_buf[off + 4];
		if (region != 0)
		{
			dirty_entry_off = off;
			break;
		}
	}
	ASSERT_NE(dirty_entry_off, 0u);

	// Helper: seed a distinct live dirty line, attempt Unfreeze with a mutated buffer, and assert rejection + clean reset.
	const auto expect_rejected_and_reset = [&](auto mutate_fn) {
		resetCache();
		SetAutoEECache(true);
		vtlb_memWrite<mem32_t>(0x01FFEFC0u, 0x55667788u);
		ASSERT_EQ(vtlb_memRead<mem32_t>(0x01FFEFC0u), 0x55667788u);

		SaveStateBase::VmStateBuffer bad = valid_buf;
		mutate_fn(bad, dirty_entry_off);

		EXPECT_FALSE(UnfreezeCacheState(bad.data(), bad.size()));
		EXPECT_FALSE(IsAutoEECacheEnabled());

		// Cache must have been reset cleanly: writeback must NOT corrupt backing RAM or NULL/low memory.
		writebackCache();
		u32 backing = 0;
		std::memcpy(&backing, &eeMem->Main[0x01FFEFC0u], 4);
		EXPECT_EQ(backing, 0x11223344u);
	};

	const auto set_entry = [](SaveStateBase::VmStateBuffer& buf, size_t off, u32 flags, u8 region, u32 offset) {
		std::memcpy(&buf[off + 0], &flags, 4);
		buf[off + 4] = region;
		std::memcpy(&buf[off + 8], &offset, 4);
	};

	// Blocker 1: CacheRegion_None with 0x800 | VALID | DIRTY (crafted NULL/low-addr writeback attack).
	expect_rejected_and_reset([&](SaveStateBase::VmStateBuffer& b, size_t off) {
		set_entry(b, off, kCacheFlagValidPfn | kCacheFlagValid | kCacheFlagDirty, 0, 0);
	});
	// CacheRegion_None with 0x800 alone, VALID alone, or DIRTY alone.
	expect_rejected_and_reset([&](SaveStateBase::VmStateBuffer& b, size_t off) {
		set_entry(b, off, kCacheFlagValidPfn, 0, 0);
	});
	expect_rejected_and_reset([&](SaveStateBase::VmStateBuffer& b, size_t off) {
		set_entry(b, off, kCacheFlagValid, 0, 0);
	});
	expect_rejected_and_reset([&](SaveStateBase::VmStateBuffer& b, size_t off) {
		set_entry(b, off, kCacheFlagDirty, 0, 0);
	});
	// Non-None region missing 0x800 (validPFN).
	expect_rejected_and_reset([&](SaveStateBase::VmStateBuffer& b, size_t off) {
		set_entry(b, off, kCacheFlagValid | kCacheFlagDirty, 1, 0);
	});
	// Out-of-range flag bits above ALL_BITS (0xFFF).
	expect_rejected_and_reset([&](SaveStateBase::VmStateBuffer& b, size_t off) {
		set_entry(b, off, 0x1000u | kCacheFlagValidPfn | kCacheFlagValid, 1, 0);
	});
	// Note 2b: DIRTY_FLAG rejected on ROM, ROM1, and ROM2 regions.
	for (u8 rom_region : {u8{2}, u8{3}, u8{4}})
	{
		expect_rejected_and_reset([&](SaveStateBase::VmStateBuffer& b, size_t off) {
			set_entry(b, off, kCacheFlagValidPfn | kCacheFlagValid | kCacheFlagDirty, rom_region, 0);
		});
	}

	// Clean (non-dirty) valid ROM cache line MUST still unfreeze cleanly.
	{
		SaveStateBase::VmStateBuffer rom_ok = valid_buf;
		set_entry(rom_ok, dirty_entry_off, kCacheFlagValidPfn | kCacheFlagValid, 2, 0);
		EXPECT_TRUE(UnfreezeCacheState(rom_ok.data(), rom_ok.size()));
	}

	// Minor 4: Invalid-PFN lines serialized by FreezeCacheState() must clear VALID|DIRTY|0x800 and round-trip cleanly.
	{
		resetCache();
		SetAutoEECache(true);
		writeCache32(0x01FFEFC0u, 0xDEADC0DEu, /*validPFN=*/false);
		SaveStateBase::VmStateBuffer inv_pfn_buf;
		memSavingState inv_writer(inv_pfn_buf);
		FreezeCacheState(inv_writer);
		ASSERT_TRUE(inv_writer.IsOkay());
		for (size_t i = 0; i < 128u; ++i)
		{
			const size_t off = kCacheHeaderSize + i * kCacheEntrySize;
			u32 flags = 0;
			std::memcpy(&flags, &inv_pfn_buf[off], 4);
			if (inv_pfn_buf[off + 4] == 0)
				EXPECT_EQ(flags & (kCacheFlagValidPfn | kCacheFlagValid | kCacheFlagDirty), 0u);
		}
		EXPECT_TRUE(UnfreezeCacheState(inv_pfn_buf.data(), inv_pfn_buf.size()));
	}
}

TEST_F(EECompatTest, CheckCacheClampsCorruptCachedTlbsCount)
{
	EnableCachedMainRamTlb();
	cachedTlbs.count = 0xFFFFFFFFu;
	EXPECT_TRUE(vtlb_CheckCache(0x00010000u));
	EXPECT_FALSE(vtlb_CheckCache(0x20010000u));
}

TEST_F(EECompatTest, UnalignedHandlerByteSplitStopsOnExceptionPcChange)
{
	g_fault_handler = {};
	const vtlbHandler h = vtlb_RegisterHandler(
		FaultHandlerRead8, FaultHandlerRead16, FaultHandlerRead32, FaultHandlerRead64, FaultHandlerRead128,
		FaultHandlerWrite8, FaultHandlerWrite16, FaultHandlerWrite32, FaultHandlerWrite64, FaultHandlerWrite128);
	vtlb_MapHandler(h, 0x15001000u, 0x1000u);
	vtlb_VMap(0x15001000u, 0x15001000u, 0x1000u);

	// Unaligned handler read: first byte changes cpuRegs.pc -> must stop immediately at 1 call (not 4).
	cpuRegs.pc = 0x00100004u;
	(void)vtlb_memRead<mem32_t>(0x15001002u);
	EXPECT_EQ(g_fault_handler.read8_calls, 1u);
	EXPECT_EQ(cpuRegs.pc, g_fault_handler.fault_pc);

	// Unaligned handler write: first byte changes cpuRegs.pc -> must stop immediately at 1 call (not 8).
	cpuRegs.pc = 0x00100008u;
	vtlb_memWrite<mem64_t>(0x15001003u, 0x1122334455667788ULL);
	EXPECT_EQ(g_fault_handler.write8_calls, 1u);
	EXPECT_EQ(cpuRegs.pc, g_fault_handler.fault_pc);

	// Page-boundary straddle into faulting handler: must stop on first faulting byte.
	g_fault_handler.read8_calls = 0;
	g_fault_handler.write8_calls = 0;
	vtlb_VMap(0x15002000u, 0x15001000u, 0x1000u);
	cpuRegs.pc = 0x0010000Cu;
	(void)vtlb_memRead<mem32_t>(0x15001FFEu);
	EXPECT_EQ(g_fault_handler.read8_calls, 1u);
	cpuRegs.pc = 0x00100010u;
	vtlb_memWrite<mem32_t>(0x15001FFEu, 0xAABBCCDDu);
	EXPECT_EQ(g_fault_handler.write8_calls, 1u);
}

#ifdef ARCH_WASM
TEST_F(EECompatTest, EEJitRuntimeLoadStateFlushesStaleBlocksBothDirections)
{
	ScopedEEJitTestConfig jit_cfg(1);
	EnableCachedMainRamTlb();

	const vtlbHandler ctrl_h = vtlb_RegisterHandler(
		JitCtrlRead8, JitCtrlRead16, JitCtrlRead32, JitCtrlRead64, JitCtrlRead128,
		JitCtrlWrite8, JitCtrlWrite16, JitCtrlWrite32, JitCtrlWrite64, JitCtrlWrite128);
	vtlb_MapHandler(ctrl_h, 0x16000000u, 0x1000u);
	vtlb_VMap(0x16000000u, 0x16000000u, 0x1000u);

	// Wrap intCpu.ExitExecution to observe RequestFlush() exit calls directly.
	g_wrapped_cpu = intCpu;
	g_wrapped_cpu.ExitExecution = WrappedExitExecution;
	Cpu = &g_wrapped_cpu;

	// RequestFlush() when NOT inside EEJit::Execute() must never call ExitExecution().
	EEJit::RequestFlush();
	EXPECT_EQ(g_exit_execution_calls, 0u);

	// Program:
	//   0x00100000: sw   zero, 0(t9)   # control trigger (phase transitions)
	//   0x00100004: j    0x00100020
	//   0x00100008: nop
	//   0x00100020: lw   s0, 0(s1)     # read cached address 0x01FFEFC0
	//   0x00100024: sw   s2, 0(s1)     # write s2 to cached address 0x01FFEFC0
	//   0x00100028: sw   s0, 4(t9)     # report read value & check backing RAM
	//   0x0010002C: j    0x00100000
	//   0x00100030: nop
	const u32 p0 = 0x00100000u;
	const u32 p1 = 0x00100020u;
	const u32 code0[] = {
		EncodeIType(OP_SW, 25, 0, 0),
		EncodeJType(OP_J, p1),
		0u,
	};
	const u32 code1[] = {
		EncodeIType(OP_LW, 17, 16, 0),
		EncodeIType(OP_SW, 17, 18, 0),
		EncodeIType(OP_SW, 25, 16, 4),
		EncodeJType(OP_J, p0),
		0u,
	};
	std::memcpy(&eeMem->Main[p0], code0, sizeof(code0));
	std::memcpy(&eeMem->Main[p1], code1, sizeof(code1));
	CodeWrites::NoteAll();

	const u32 target_addr = 0x01FFEFC0u;
	const u32 init_ram = 0x11111111u;
	std::memcpy(&eeMem->Main[target_addr], &init_ram, 4);

	cpuRegs.pc = p0;
	cpuRegs.branch = 0;
	cpuRegs.GPR.n.sp.UL[0] = 0x01FFF000u;
	cpuRegs.GPR.r[17].UD[0] = target_addr; // s1
	cpuRegs.GPR.r[18].UD[0] = 0x22222222u; // s2
	cpuRegs.GPR.r[25].UD[0] = 0x16000000u; // t9

	int phase = 0;
	bool done = false;
	u32 observed_phase0 = 0;
	u32 observed_phase1 = 0;
	u32 observed_phase2 = 0;
	u32 ram_after_phase1 = 0;
	u32 ram_after_phase2 = 0;
	u32 exit_calls_on_event_flush = 0;

	g_jit_ctrl_write32 = [&](u32 addr, u32 val) {
		if ((addr & 0xFFFu) == 0)
		{
			if (phase == 1)
			{
				// Simulate runtime LoadState transitioning CHECK_CACHE: false -> true inside intEventTest().
				ASSERT_TRUE(EEJit::IsInExecute());
				eeEventTestIsActive = true;
				const u32 before_exits = g_exit_execution_calls;
				Cpu->Reset(); // PreLoadPrep -> ClearCPUExecutionCaches -> intReset -> EEJit::RequestFlush()
				exit_calls_on_event_flush = g_exit_execution_calls - before_exits;
				// Must NOT have longjmp'd while eeEventTestIsActive == true; finish loading dirty DCache!
				resetCache();
				SetAutoEECache(true);
				const u32 base_ram = 0x33333333u;
				std::memcpy(&eeMem->Main[target_addr], &base_ram, 4);
				writeCache32(target_addr, 0xCAFEBABEu);
				CodeWrites::NoteAll();
				eeEventTestIsActive = false;
				// Simulate intEventTest() exiting via intSafeExitExecution() right after _cpuEventTest_Shared().
				cpuRegs.GPR.r[18].UD[0] = 0x44444444u; // s2 to write into DCache (must NOT hit backing RAM!)
				intCpu.ExitExecution();
			}
			else if (phase == 2)
			{
				// Simulate runtime LoadState transitioning CHECK_CACHE: true -> false while EEJit::Execute() is active.
				ASSERT_TRUE(EEJit::IsInExecute());
				eeEventTestIsActive = true;
				Cpu->Reset();
				resetCache();
				ResetAutoEECache();
				const u32 loaded_ram = 0x55555555u;
				std::memcpy(&eeMem->Main[target_addr], &loaded_ram, 4);
				CodeWrites::NoteAll();
				eeEventTestIsActive = false;
				cpuRegs.GPR.r[18].UD[0] = 0x66666666u; // s2 must write directly to RAM!
				intCpu.ExitExecution();
			}
		}
		else if ((addr & 0xFFFu) == 4)
		{
			if (phase == 0)
			{
				// Warmup with CHECK_CACHE == false completed; blocks p0 and p1 are now compiled with !CHECK_CACHE.
				observed_phase0 = val;
				phase = 1;
			}
			else if (phase == 1)
			{
				// Post false->true LoadState: MUST have flushed stale p1 block, read 0xCAFEBABE from DCache,
				// and written 0x44444444 into DCache without modifying backing RAM (0x33333333)!
				observed_phase1 = val;
				std::memcpy(&ram_after_phase1, &eeMem->Main[target_addr], 4);
				phase = 2;
			}
			else if (phase == 2)
			{
				// Post true->false LoadState: MUST have flushed stale p1 block, read 0x55555555 from RAM,
				// and written 0x66666666 directly into backing RAM!
				observed_phase2 = val;
				std::memcpy(&ram_after_phase2, &eeMem->Main[target_addr], 4);
				done = true;
				intCpu.ExitExecution();
			}
		}
	};

	for (int iter = 0; iter < 16 && !done; ++iter)
		Cpu->Execute();

	ASSERT_TRUE(done);
	EXPECT_EQ(exit_calls_on_event_flush, 1u);
	EXPECT_EQ(observed_phase0, 0x11111111u);
	EXPECT_EQ(observed_phase1, 0xCAFEBABEu);
	EXPECT_EQ(ram_after_phase1, 0x33333333u);
	EXPECT_EQ(observed_phase2, 0x55555555u);
	EXPECT_EQ(ram_after_phase2, 0x66666666u);
	EXPECT_FALSE(IsAutoEECacheEnabled());
}

TEST_F(EECompatTest, EEJitDelaySlotAutoDCacheViaDoBranchAndIntDoBranchFlushesStaleBlocks)
{
	const vtlbHandler ctrl_h = vtlb_RegisterHandler(
		JitCtrlRead8, JitCtrlRead16, JitCtrlRead32, JitCtrlRead64, JitCtrlRead128,
		JitCtrlWrite8, JitCtrlWrite16, JitCtrlWrite32, JitCtrlWrite64, JitCtrlWrite128);
	vtlb_MapHandler(ctrl_h, 0x16000000u, 0x1000u);
	vtlb_VMap(0x16000000u, 0x16000000u, 0x1000u);

	const auto run_branch_case = [&](int mode_kind) {
		ScopedEEJitTestConfig jit_cfg(1);
		resetCache();
		ResetAutoEECache();
		EnableCachedMainRamTlb();
		std::memset(&eeMem->Main[0x00100000u], 0, 0x3000u);
		std::memset(&eeMem->Main[0x01FFE000u], 0, 0x2000u);

		const u32 cached_addr = 0x01FFEFC0u;
		const u32 uncached_addr = 0x21FFEFC0u;

		// Target block at 0x00102000: pre-compiled with !CHECK_CACHE before the branch runs!
		//   0x00102000: beq  t0, zero, +4 -> 0x00102014 (warmup exit when t0 == 0)
		//   0x00102004: nop
		//   0x00102008: sw   s2, 0(s1)   # cached store 0xAAAAAAAA -> must go to DCache, NOT backing RAM!
		//   0x0010200C: lw   s3, 0(s4)   # uncached read -> must still see 0x11223344!
		//   0x00102010: lw   s5, 0(s1)   # cached read -> must see 0xAAAAAAAA!
		//   0x00102014: sw   zero, 0(t9) # exit
		//   0x00102018: j    0x00102014
		//   0x0010201C: nop
		const u32 target_pc = 0x00102000u;
		const u32 target_code[] = {
			EncodeIType(OP_BEQ, 8, 0, 4),
			0u,
			EncodeIType(OP_SW, 17, 18, 0),
			EncodeIType(OP_LW, 20, 19, 0),
			EncodeIType(OP_LW, 17, 21, 0),
			EncodeIType(OP_SW, 25, 0, 0),
			EncodeJType(OP_J, target_pc + 0x14u),
			0u,
		};
		std::memcpy(&eeMem->Main[target_pc], target_code, sizeof(target_code));

		u32 entry_pc = 0;
		if (mode_kind == 0)
		{
			// Mode 0: Page-boundary taken branch (0x00100FFC -> 0x00102000, delay slot at 0x00101000).
			// Forces EmitFallback -> doBranch() -> Leave(kAnyPc) -> kFnLookup!
			entry_pc = 0x00100FFCu;
			const u32 insn_beq = EncodeIType(OP_BEQ, 0, 0, static_cast<s16>((target_pc - (entry_pc + 4u)) >> 2));
			const u32 insn_ds = EncodeIType(OP_SW, 20, 16, 0); // sw s0, 0(s4) -> uncached 0x21FFEFC0
			std::memcpy(&eeMem->Main[entry_pc], &insn_beq, 4);
			std::memcpy(&eeMem->Main[entry_pc + 4u], &insn_ds, 4);
		}
		else if (mode_kind == 1)
		{
			// Mode 1: Page-boundary taken branch targeting its OWN delay slot (target == pc + 4) via doBranch()!
			// Delay slot triggers auto-DCache on first execution; second execution (at target == pc + 4) jumps to target_pc.
			//   0x00100FFC: beq zero, zero, 0 (target = 0x00101000 = pc + 4)
			//   0x00101000: sw  s0, 0(s4)     (delay slot -> triggers auto-DCache!)
			//   0x00101004: j   0x00102000
			//   0x00101008: nop
			entry_pc = 0x00100FFCu;
			const u32 insn_beq = EncodeIType(OP_BEQ, 0, 0, 0);
			const u32 insn_ds = EncodeIType(OP_SW, 20, 16, 0);
			const u32 insn_j = EncodeJType(OP_J, target_pc);
			const u32 insn_nop = 0u;
			std::memcpy(&eeMem->Main[entry_pc], &insn_beq, 4);
			std::memcpy(&eeMem->Main[0x00101000u], &insn_ds, 4);
			std::memcpy(&eeMem->Main[0x00101004u], &insn_j, 4);
			std::memcpy(&eeMem->Main[0x00101008u], &insn_nop, 4);
		}
		else if (mode_kind == 2)
		{
			// Mode 2: COP0 taken branch BC0T (EmitFallback -> intDoBranch() -> Leave(kAnyPc) -> kFnLookup).
			entry_pc = 0x00100000u;
			const u32 insn_bc0t = EncodeIType(OP_COP0, 8, 1, static_cast<s16>((target_pc - (entry_pc + 4u)) >> 2));
			const u32 insn_ds = EncodeIType(OP_SW, 20, 16, 0);
			std::memcpy(&eeMem->Main[entry_pc], &insn_bc0t, 4);
			std::memcpy(&eeMem->Main[entry_pc + 4u], &insn_ds, 4);
		}
		else
		{
			// Mode 3: Untaken branch whose delay slot at pc + 4 triggers auto-DCache, followed directly by
			// cached store/reads in the SAME pre-compiled block!
			entry_pc = 0x00100000u;
			const u32 block[] = {
				EncodeIType(OP_BEQ, 8, 0, 10), // not taken when t0 == 1
				EncodeIType(OP_SW, 20, 16, 0), // pc+4: delay slot -> uncached store 0x11223344 (triggers auto-DCache!)
				EncodeIType(OP_SW, 17, 18, 0), // pc+8: cached store 0xAAAAAAAA -> must NOT execute in stale block!
				EncodeIType(OP_LW, 20, 19, 0), // pc+12: uncached read -> must see 0x11223344!
				EncodeIType(OP_LW, 17, 21, 0), // pc+16: cached read -> must see 0xAAAAAAAA!
				EncodeIType(OP_SW, 25, 0, 0),  // exit
				EncodeJType(OP_J, entry_pc + 20u),
				0u,
			};
			std::memcpy(&eeMem->Main[entry_pc], block, sizeof(block));
		}
		CodeWrites::NoteAll();

		bool done = false;
		g_jit_ctrl_write32 = [&](u32, u32) {
			done = true;
			Cpu->ExitExecution();
		};

		// Step 1: Pre-compile target_pc (and for mode 3, pre-compile entry_pc with safe address) with !CHECK_CACHE.
		cpuRegs.GPR.n.sp.UL[0] = 0x01FFF000u;
		cpuRegs.GPR.r[16].UD[0] = 0x11223344u; // s0
		cpuRegs.GPR.r[17].UD[0] = cached_addr; // s1
		cpuRegs.GPR.r[18].UD[0] = 0xAAAAAAAAu; // s2
		cpuRegs.GPR.r[19].UD[0] = 0u;          // s3
		cpuRegs.GPR.r[21].UD[0] = 0u;          // s5
		cpuRegs.GPR.r[25].UD[0] = 0x16000000u; // t9

		if (mode_kind != 3)
		{
			cpuRegs.pc = target_pc;
			cpuRegs.branch = 0;
			cpuRegs.GPR.r[8].UD[0] = 0; // warmup exit
			cpuRegs.GPR.r[20].UD[0] = uncached_addr;
			done = false;
			for (int i = 0; i < 4 && !done; ++i)
				Cpu->Execute();
			ASSERT_TRUE(done);
			ASSERT_FALSE(IsAutoEECacheEnabled());
		}
		else
		{
			// Pre-compile entry_pc with $s4 pointing far from $sp so !CHECK_CACHE stays false during warmup.
			cpuRegs.pc = entry_pc;
			cpuRegs.branch = 0;
			cpuRegs.GPR.r[8].UD[0] = 1; // BEQ t0, zero not taken
			cpuRegs.GPR.r[20].UD[0] = 0x20400000u;
			done = false;
			for (int i = 0; i < 4 && !done; ++i)
				Cpu->Execute();
			ASSERT_TRUE(done);
			ASSERT_FALSE(IsAutoEECacheEnabled());
		}

		// Step 2: Execute the branch + delay-slot uncached-stack hazard!
		cpuRegs.pc = entry_pc;
		cpuRegs.branch = 0;
		cpuRegs.GPR.r[8].UD[0] = 1;
		cpuRegs.GPR.r[19].UD[0] = 0;
		cpuRegs.GPR.r[20].UD[0] = uncached_addr;
		cpuRegs.GPR.r[21].UD[0] = 0;
		done = false;
		for (int i = 0; i < 8 && !done; ++i)
			Cpu->Execute();

		ASSERT_TRUE(done) << "mode_kind=" << mode_kind;
		EXPECT_TRUE(IsAutoEECacheEnabled()) << "mode_kind=" << mode_kind;
		EXPECT_EQ(cpuRegs.branch, 0) << "mode_kind=" << mode_kind;
		EXPECT_EQ(cpuRegs.GPR.r[19].UL[0], 0x11223344u) << "mode_kind=" << mode_kind;
		EXPECT_EQ(cpuRegs.GPR.r[21].UL[0], 0xAAAAAAAAu) << "mode_kind=" << mode_kind;
		u32 backing = 0;
		std::memcpy(&backing, &eeMem->Main[cached_addr], 4);
		EXPECT_EQ(backing, 0x11223344u) << "mode_kind=" << mode_kind;
	};

	run_branch_case(0); // page-boundary taken branch -> doBranch()
	run_branch_case(1); // page-boundary taken branch target == pc + 4 -> doBranch()
	run_branch_case(2); // COP0 BC0T taken branch -> intDoBranch()
	run_branch_case(3); // untaken branch delay slot -> same pre-compiled block
}

TEST_F(EECompatTest, EEJitSdlSdrUncachedStackWatchParityAtUnalignedSp)
{
	const vtlbHandler ctrl_h = vtlb_RegisterHandler(
		JitCtrlRead8, JitCtrlRead16, JitCtrlRead32, JitCtrlRead64, JitCtrlRead128,
		JitCtrlWrite8, JitCtrlWrite16, JitCtrlWrite32, JitCtrlWrite64, JitCtrlWrite128);
	vtlb_MapHandler(ctrl_h, 0x16000000u, 0x1000u);
	vtlb_VMap(0x16000000u, 0x16000000u, 0x1000u);

	const auto run_store_case = [&](u32 op, int jit_mode, u32 sp, u32 addr) -> bool {
		ScopedEEJitTestConfig jit_cfg(jit_mode);
		resetCache();
		ResetAutoEECache();
		EnableCachedMainRamTlb();

		const u32 code_pc = 0x00100000u;
		const u32 block[] = {
			EncodeIType(op, 4, 8, 0),    // sdl/sdr t0, 0(a0)
			EncodeIType(OP_SW, 25, 0, 0), // exit
			EncodeJType(OP_J, code_pc + 4u),
			0u,
		};
		std::memcpy(&eeMem->Main[code_pc], block, sizeof(block));
		CodeWrites::NoteAll();

		bool done = false;
		g_jit_ctrl_write32 = [&](u32, u32) {
			done = true;
			Cpu->ExitExecution();
		};

		cpuRegs.pc = code_pc;
		cpuRegs.branch = 0;
		cpuRegs.GPR.n.sp.UL[0] = sp;
		cpuRegs.GPR.r[4].UD[0] = addr; // a0
		cpuRegs.GPR.r[8].UD[0] = 0x0123456789ABCDEFULL;
		cpuRegs.GPR.r[25].UD[0] = 0x16000000u;

		for (int i = 0; i < 4 && !done; ++i)
			Cpu->Execute();
		EXPECT_TRUE(done);
		return IsAutoEECacheEnabled();
	};

	// Unaligned $sp = 0x01FFF004, addr = 0x21FFF405:
	//   unmasked pa - sp_pa = +0x401 (outside +0x3FF), masked (addr & ~7) - sp_pa = +0x3FC (inside +0x3FF!).
	// Both -eejit 0 and -eejit 1 MUST trigger identically for SDL and SDR!
	for (u32 op : {OP_SDL, OP_SDR})
	{
		EXPECT_TRUE(run_store_case(op, 0, 0x01FFF004u, 0x21FFF405u));
		EXPECT_TRUE(run_store_case(op, 1, 0x01FFF004u, 0x21FFF405u));

		// Just outside boundary even after masking: addr = 0x21FFF408 -> pa_masked - sp_pa = +0x404 >= +0x400.
		EXPECT_FALSE(run_store_case(op, 0, 0x01FFF004u, 0x21FFF408u));
		EXPECT_FALSE(run_store_case(op, 1, 0x01FFF004u, 0x21FFF408u));
	}
}
#endif
