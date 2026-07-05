/**
 * scripts/agent-executor-v3.mjs
 * ─────────────────────────────────────────────────────────────────────────────
 * Kinetix Agent Executor v3 — Arc Testnet
 *
 * THAY ĐỔI SO VỚI v2:
 *   Thêm bước INSERT DRAFT vào bảng `automated_swaps` TRƯỚC khi gọi Circle API.
 *
 * Tại sao cần làm vậy?
 *   v2: Circle API tạo tx → webhook bắn về → tìm automated_swaps theo
 *       circle_tx_id → KHÔNG thấy → ghi orphan (PATH B), không linked.
 *
 *   v3: Insert draft (status=PENDING, circle_tx_id=NULL) → gọi Circle API →
 *       nhận circle_tx_id → update draft với circle_tx_id → webhook về →
 *       tìm thấy record → PATH A đầy đủ (có swap ID, có session, có fee).
 *
 * LUỒNG V3:
 *   1. Validate env vars
 *   2. Kiểm tra balance ví
 *   3. Insert draft record vào automated_swaps (status=PENDING)
 *   4. Gọi Circle API tạo transaction
 *   5. Update draft record với circle_tx_id thật (status=SUBMITTED)
 *   6. Poll đến khi terminal state
 *   7. Log kết quả + link explorer
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { initiateDeveloperControlledWalletsClient } from "@circle-fin/developer-controlled-wallets";
import { createClient } from "@supabase/supabase-js";
import { randomUUID } from "crypto";

// ── Config ────────────────────────────────────────────────────────────────────

const CIRCLE_API_KEY       = process.env.CIRCLE_API_KEY;
const CIRCLE_ENTITY_SECRET = process.env.CIRCLE_ENTITY_SECRET;
const KEEPER_WALLET_ID     = process.env.KEEPER_WALLET_ID;
const SUPABASE_URL         = process.env.NEXT_PUBLIC_SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

// ── Chỉnh thông tin giao dịch tại đây ────────────────────────────────────────
const RECIPIENT_ADDRESS = "0xf956269c831ce50e01ce45c4a1175e709d8ce097";
const AMOUNT_USDC       = "1";
const FROM_TOKEN        = "USDC";
const TO_TOKEN          = "USDC";        // transfer cùng loại; đổi thành "EURC" nếu là swap
const USDC_CONTRACT     = "0x3600000000000000000000000000000000000000";
const PLATFORM_FEE_BPS  = 30;            // 0.30%

// ── Env Validation ────────────────────────────────────────────────────────────

function checkEnv() {
  const missing = [];
  if (!CIRCLE_API_KEY)       missing.push("CIRCLE_API_KEY");
  if (!CIRCLE_ENTITY_SECRET) missing.push("CIRCLE_ENTITY_SECRET");
  if (!KEEPER_WALLET_ID)     missing.push("KEEPER_WALLET_ID");
  if (!SUPABASE_URL)         missing.push("NEXT_PUBLIC_SUPABASE_URL");
  if (!SUPABASE_SERVICE_KEY) missing.push("SUPABASE_SERVICE_ROLE_KEY");
  if (missing.length) {
    console.error(`\n❌ Thiếu biến môi trường: ${missing.join(", ")}\n`);
    process.exit(1);
  }
}

// ── Supabase Client ───────────────────────────────────────────────────────────

function getSupabase() {
  return createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

// ── Poll Helper ───────────────────────────────────────────────────────────────

async function pollStatus(client, txId, maxAttempts = 30) {
  const TERMINAL = ["COMPLETE", "CONFIRMED", "FAILED", "DENIED", "CANCELLED"];
  console.log(`\n⏳ Polling trạng thái (tối đa ${maxAttempts} lần, mỗi 3s)...`);
  for (let i = 1; i <= maxAttempts; i++) {
    await new Promise(r => setTimeout(r, 3000));
    try {
      const res = await client.getTransaction({ id: txId });
      const tx = res.data?.transaction ?? res.data;
      const state  = tx?.state;
      const txHash = tx?.txHash;
      process.stdout.write(`\r   [${i}/${maxAttempts}] State: ${state ?? "PENDING"}          `);
      if (TERMINAL.includes(state)) {
        console.log();
        return { state, txHash };
      }
    } catch (e) {
      process.stdout.write(`\r   [${i}/${maxAttempts}] Poll error: ${e.message}  `);
    }
  }
  console.log();
  return { state: "TIMEOUT", txHash: null };
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  checkEnv();

  console.log("\n🚀 Kinetix Agent Executor v3 — Arc Testnet");
  console.log("══════════════════════════════════════════════════════");
  console.log(`📤 Ví gửi   : ${KEEPER_WALLET_ID}`);
  console.log(`📥 Ví nhận  : ${RECIPIENT_ADDRESS}`);
  console.log(`💵 Số tiền  : ${AMOUNT_USDC} ${FROM_TOKEN}`);
  console.log(`🔁 Swap     : ${FROM_TOKEN} → ${TO_TOKEN}`);
  console.log(`🌐 Mạng     : ARC-TESTNET`);
  console.log("══════════════════════════════════════════════════════");

  const circleClient = initiateDeveloperControlledWalletsClient({
    apiKey: CIRCLE_API_KEY,
    entitySecret: CIRCLE_ENTITY_SECRET,
  });
  const supabase = getSupabase();

  // ── BƯỚC 1: Kiểm tra balance ──────────────────────────────────────────────
  console.log("\n→ Kiểm tra balance ví Keeper...");
  try {
    const balRes = await circleClient.getWalletTokenBalance({ id: KEEPER_WALLET_ID });
    const balances = balRes.data?.tokenBalances ?? [];
    if (balances.length === 0) {
      console.log("   ⚠️  Ví chưa có token. Nạp USDC tại: https://faucet.circle.com (chọn Arc Testnet)");
      process.exit(0);
    }
    for (const b of balances) {
      const sym = b.token?.symbol ?? "?";
      console.log(`   • ${sym}: ${b.amount}`);
    }
  } catch (e) {
    console.warn(`   ⚠️  Không lấy được balance: ${e.message}`);
  }

  // ── BƯỚC 2: Insert DRAFT record vào automated_swaps ──────────────────────
  // Dùng idempotency key để tránh tạo duplicate nếu script bị chạy lại
  const idempotencyKey = `executor-v3-${Date.now()}-${randomUUID().slice(0, 8)}`;
  const fromAmount     = parseFloat(AMOUNT_USDC);
  const platformFeeAmount = fromAmount * (PLATFORM_FEE_BPS / 10_000);

  console.log(`\n→ [v3] Insert draft record vào automated_swaps...`);
  console.log(`   idempotency_key: ${idempotencyKey}`);

  const draftRecord = {
    idempotency_key:    idempotencyKey,
    initiator:          'manual',         // 'manual' = chạy tay bằng script
    from_token:         FROM_TOKEN,
    to_token:           TO_TOKEN,
    from_amount:        fromAmount,
    platform_fee_bps:   PLATFORM_FEE_BPS,
    platform_fee_amount: platformFeeAmount,
    agent_fee_amount:   0,
    status:             'PENDING',
    retry_count:        0,
    metadata: {
      executor_version: 'v3',
      recipient:        RECIPIENT_ADDRESS,
      wallet_id:        KEEPER_WALLET_ID,
      script_run_at:    new Date().toISOString(),
    },
  };

  const { data: insertedSwap, error: insertError } = await supabase
    .from('automated_swaps')
    .insert(draftRecord)
    .select('id')
    .single();

  if (insertError) {
    console.error(`\n❌ Không thể insert draft record vào automated_swaps:`);
    console.error(`   ${insertError.message}`);
    console.error(`   Code: ${insertError.code}`);
    console.error(`\n   ℹ️  Nếu lỗi liên quan đến cột không tồn tại, check lại schema SQL.`);
    process.exit(1);
  }

  const swapDbId = insertedSwap.id;
  console.log(`   ✅ Draft record tạo thành công`);
  console.log(`   swap_id (DB): ${swapDbId}`);

  // ── BƯỚC 3: Cập nhật status → SUBMITTED (chuẩn bị gọi Circle) ────────────
  await supabase
    .from('automated_swaps')
    .update({ status: 'SUBMITTED', updated_at: new Date().toISOString() })
    .eq('id', swapDbId);

  // ── BƯỚC 4: Gọi Circle API tạo transaction ────────────────────────────────
  console.log(`\n→ Gửi ${AMOUNT_USDC} ${FROM_TOKEN} tới ${RECIPIENT_ADDRESS}...`);
  let txId, initialState;

  try {
    const txRes = await circleClient.createTransaction({
      walletId:           KEEPER_WALLET_ID,
      blockchain:         "ARC-TESTNET",
      tokenAddress:       USDC_CONTRACT,
      destinationAddress: RECIPIENT_ADDRESS,
      amounts:            [AMOUNT_USDC],
      fee: { type: "level", config: { feeLevel: "MEDIUM" } },
    });

    const txData = txRes.data?.transaction ?? txRes.data ?? {};
    txId         = txData.id ?? txData.transactionId;
    initialState = txData.state;

    console.log(`\n   Raw response:`, JSON.stringify(txRes.data, null, 2));

    if (!txId) {
      console.error("\n❌ Không tìm được transaction ID trong response.");
      // Đánh dấu FAILED trong DB
      await supabase
        .from('automated_swaps')
        .update({ status: 'FAILED', last_error: 'No txId in Circle response', updated_at: new Date().toISOString() })
        .eq('id', swapDbId);
      process.exit(1);
    }

    console.log(`\n   ✅ Transaction tạo thành công!`);
    console.log(`   Circle TX ID : ${txId}`);
    console.log(`   State        : ${initialState}`);

  } catch (e) {
    console.error(`\n❌ Lỗi gọi Circle API: ${e.message}`);
    // Đánh dấu FAILED trong DB
    await supabase
      .from('automated_swaps')
      .update({ status: 'FAILED', last_error: e.message, updated_at: new Date().toISOString() })
      .eq('id', swapDbId);
    if (e.response?.data) console.error("   Detail:", JSON.stringify(e.response.data, null, 2));
    process.exit(1);
  }

  // ── BƯỚC 5: Update draft record với circle_tx_id thật ────────────────────
  console.log(`\n→ [v3] Update automated_swaps với circle_tx_id thật...`);

  const { error: updateError } = await supabase
    .from('automated_swaps')
    .update({
      circle_tx_id: txId,
      status:       'SUBMITTED',
      updated_at:   new Date().toISOString(),
    })
    .eq('id', swapDbId);

  if (updateError) {
    console.warn(`   ⚠️  Không update được circle_tx_id: ${updateError.message}`);
    console.warn(`   Webhook sẽ không khớp được — sẽ rơi vào PATH B (orphan record)`);
  } else {
    console.log(`   ✅ circle_tx_id đã gắn vào swap record`);
    console.log(`   swap_id: ${swapDbId} ↔ circle_tx_id: ${txId}`);
    console.log(`\n   🎯 Khi webhook về, hệ thống sẽ chạy PATH A (full match).`);
  }

  // ── BƯỚC 6: Poll trạng thái ───────────────────────────────────────────────
  const { state, txHash } = await pollStatus(circleClient, txId);

  // ── BƯỚC 7: Final update sau khi poll xong ────────────────────────────────
  const finalStatus = (state === "COMPLETE" || state === "CONFIRMED")
    ? 'CONFIRMED'
    : (["FAILED","DENIED","CANCELLED"].includes(state))
      ? 'FAILED'
      : 'SUBMITTED'; // TIMEOUT hoặc vẫn đang pending

  await supabase
    .from('automated_swaps')
    .update({
      status:     finalStatus,
      settled_at: finalStatus !== 'SUBMITTED' ? new Date().toISOString() : undefined,
      updated_at: new Date().toISOString(),
      metadata: {
        executor_version: 'v3',
        tx_hash:          txHash,
        poll_final_state: state,
        recipient:        RECIPIENT_ADDRESS,
      },
    })
    .eq('id', swapDbId);

  // ── BƯỚC 8: Output kết quả ────────────────────────────────────────────────
  console.log("\n══════════════════════════════════════════════════════");
  if (state === "COMPLETE" || state === "CONFIRMED") {
    console.log(`✅ THÀNH CÔNG!`);
    console.log(`   TX Hash  : ${txHash}`);
    console.log(`   Explorer : https://testnet.arcscan.app/tx/${txHash}`);
    console.log(`   Swap ID  : ${swapDbId}`);
    console.log(`\n📡 Webhook đang về — Dashboard sẽ cập nhật PATH A (có swap ID đầy đủ).`);
  } else if (["FAILED","DENIED","CANCELLED"].includes(state)) {
    console.error(`❌ Transaction thất bại — State: ${state}`);
    console.log(`   Swap ID  : ${swapDbId} (status=FAILED đã ghi vào DB)`);
  } else {
    console.log(`⏳ State: ${state} — chưa settle, webhook sẽ update sau.`);
    console.log(`   Swap ID  : ${swapDbId} (status=SUBMITTED trong DB)`);
    console.log(`   Circle Console: https://console.circle.com`);
  }
  console.log("══════════════════════════════════════════════════════\n");
}

main().catch(e => {
  console.error("\n❌ Lỗi không mong muốn:", e.message);
  console.error(e.stack);
  process.exit(1);
});
