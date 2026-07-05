/**
 * scripts/register-entity-secret.mjs
 * ─────────────────────────────────────────────────────────────────────────────
 * Đăng ký Entity Secret với Circle — BẮT BUỘC chạy 1 lần trước khi tạo wallet
 * hay ký bất kỳ giao dịch nào. Entity Secret là khóa bí mật bạn tự generate
 * (KHÔNG do Circle cấp), Circle chỉ lưu lại bản mã hóa (ciphertext) public key
 * tương ứng để về sau xác thực mỗi request ký giao dịch.
 *
 * Chạy: node --env-file=.env.local scripts/register-entity-secret.mjs
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { registerEntitySecretCiphertext } from '@circle-fin/developer-controlled-wallets';
import { writeFileSync } from 'fs';

const apiKey = process.env.CIRCLE_API_KEY;
const entitySecret = process.env.CIRCLE_ENTITY_SECRET;

if (!apiKey || !apiKey.startsWith('TEST_API_KEY:')) {
  console.error('❌ CIRCLE_API_KEY thiếu hoặc sai định dạng (phải bắt đầu bằng TEST_API_KEY:...)');
  console.error('   Kiểm tra .env.local — copy từ console.circle.com → API Keys → tạo key loại "API Key" (không phải Kit Key)');
  process.exit(1);
}

if (!entitySecret || entitySecret.length !== 64) {
  console.error('❌ CIRCLE_ENTITY_SECRET thiếu hoặc sai độ dài (phải đúng 64 ký tự hex)');
  process.exit(1);
}

console.log('→ Đang đăng ký Entity Secret với Circle...');

try {
  const response = await registerEntitySecretCiphertext({
    apiKey,
    entitySecret,
  });

  console.log('\n✅ ĐĂNG KÝ THÀNH CÔNG!\n');

  const recoveryFile = response?.data?.recoveryFile;
  if (recoveryFile) {
    const filename = `recovery_file_${Date.now()}.dat`;
    writeFileSync(filename, recoveryFile);
    console.log(`📄 Recovery file đã lưu tại: ${filename}`);
    console.log('   ⚠️  LƯU FILE NÀY AN TOÀN — dùng để khôi phục nếu mất Entity Secret sau này.');
    console.log('   ⚠️  KHÔNG commit file này lên git (thêm vào .gitignore).\n');
  } else {
    console.log('⚠️  Không thấy recoveryFile trong response — kiểm tra lại response object:');
    console.log(JSON.stringify(response?.data, null, 2));
  }

  console.log('→ Bước tiếp theo: chạy node --env-file=.env.local scripts/wallet-generate.mjs');
} catch (err) {
  console.error('\n❌ ĐĂNG KÝ THẤT BẠI:\n');

  const status = err?.response?.status;
  const body = err?.response?.data;

  if (status === 400 && JSON.stringify(body ?? {}).includes('already')) {
    console.error('   → Entity Secret này ĐÃ ĐƯỢC ĐĂNG KÝ từ trước rồi. Đây KHÔNG phải lỗi —');
    console.error('     bạn có thể bỏ qua bước này và chạy thẳng wallet-generate.mjs.');
  } else if (status === 401) {
    console.error('   → CIRCLE_API_KEY không hợp lệ hoặc đã hết hạn. Tạo lại key mới tại console.circle.com.');
  } else {
    console.error('   Status:', status);
    console.error('   Body:', JSON.stringify(body, null, 2));
    console.error('   Message:', err?.message);
  }
  process.exit(1);
}
