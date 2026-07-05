/**
 * scripts/wallet-generate.mjs
 * ─────────────────────────────────────────────────────────────────────────────
 * Tạo Wallet Set + 1 Developer-Controlled Wallet thật trên ARC-TESTNET, dùng
 * làm Keeper Wallet cho hệ thống. Yêu cầu Entity Secret đã đăng ký thành công
 * (chạy register-entity-secret.mjs trước).
 *
 * Chạy: node --env-file=.env.local scripts/wallet-generate.mjs
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { initiateDeveloperControlledWalletsClient } from '@circle-fin/developer-controlled-wallets';

const apiKey = process.env.CIRCLE_API_KEY;
const entitySecret = process.env.CIRCLE_ENTITY_SECRET;
const blockchain = process.env.CIRCLE_BLOCKCHAIN || 'ARC-TESTNET';

if (!apiKey || !entitySecret) {
  console.error('❌ Thiếu CIRCLE_API_KEY hoặc CIRCLE_ENTITY_SECRET trong .env.local');
  process.exit(1);
}

const client = initiateDeveloperControlledWalletsClient({ apiKey, entitySecret });

console.log(`→ Đang tạo Wallet Set trên ${blockchain}...`);

try {
  // 1. Tạo Wallet Set (nhóm chứa các ví, mỗi entity có thể có nhiều set)
  const walletSetRes = await client.createWalletSet({ name: 'Kinetix Keeper Wallets' });
  const walletSetId = walletSetRes?.data?.walletSet?.id;

  if (!walletSetId) {
    console.error('❌ Không lấy được walletSetId. Response:');
    console.error(JSON.stringify(walletSetRes?.data, null, 2));
    process.exit(1);
  }

  console.log(`✅ Wallet Set tạo thành công: ${walletSetId}\n`);

  // 2. Tạo 1 wallet (SCA = Smart Contract Account, hỗ trợ gas sponsorship sau này)
  console.log(`→ Đang tạo Keeper Wallet trên ${blockchain}...`);

  const walletsRes = await client.createWallets({
    blockchains: [blockchain],
    count: 1,
    walletSetId,
    accountType: 'SCA',
  });

  const wallet = walletsRes?.data?.wallets?.[0];

  if (!wallet) {
    console.error('❌ Không tạo được wallet. Response:');
    console.error(JSON.stringify(walletsRes?.data, null, 2));
    process.exit(1);
  }

  console.log('✅ Keeper Wallet tạo thành công!\n');
  console.log('────────────────────────────────────────────────────');
  console.log(`Wallet ID : ${wallet.id}`);
  console.log(`Address   : ${wallet.address}`);
  console.log(`Blockchain: ${wallet.blockchain}`);
  console.log(`State     : ${wallet.state}`);
  console.log('────────────────────────────────────────────────────\n');

  console.log('→ COPY 2 DÒNG SAU VÀO .env.local:\n');
  console.log(`CIRCLE_WALLET_SET_ID=${walletSetId}`);
  console.log(`KEEPER_WALLET_ID=${wallet.id}\n`);

  console.log('💡 Lưu ý: wallet mới tạo CHƯA có balance. Nếu cần test nạp USDC/EURC test,');
  console.log('   dùng Circle Faucet: https://faucet.circle.com (chọn Arc Testnet, dán Address ở trên).');
} catch (err) {
  console.error('\n❌ TẠO WALLET THẤT BẠI:\n');
  const status = err?.response?.status;
  const body = err?.response?.data;
  console.error('   Status:', status);
  console.error('   Body:', JSON.stringify(body, null, 2));
  console.error('   Message:', err?.message);

  if (status === 401 || JSON.stringify(body ?? {}).toLowerCase().includes('entity secret')) {
    console.error('\n   → Khả năng cao: Entity Secret CHƯA được đăng ký.');
    console.error('     Chạy: node --env-file=.env.local scripts/register-entity-secret.mjs');
  }
  process.exit(1);
}
