# Telegram Bot Setup Guide — BotFather

## Step 1: Tạo Bot Token từ Telegram BotFather

### **1.1 Mở Telegram, tìm @BotFather**

1. Mở Telegram app
2. Tìm kiếm: `@BotFather`
3. Start chat với BotFather
4. Send message: `/newbot`

### **1.2 BotFather sẽ hỏi:**

```
🤖 Alright, a new bot. How are we going to call it? Please choose a name for your bot.
```

**Trả lời:** `Kinetix Agent Bot` (hay tên bất kì)

```
Good. Now let's choose a username for your bot. It must end in `bot`. Like this, for example: TetrisBot or tetris_bot.
```

**Trả lời:** `kinetix_arc_testnet_bot` (phải unique, chứa `_bot`)

### **1.3 BotFather sẽ trả về Token**

```
Done! Congratulations on your new bot. You will find it at t.me/kinetix_arc_testnet_bot. 
You can now add a description, about section and commands list.

Use this token to access the HTTP API:
7923456789:AAE-Xxxxxxxxxxx_xxxxxxxxxxxxxxxx

Keep your token secure and store it safely!
```

**Lưu token này!** Ví dụ: `7923456789:AAE-Xxxxxxxxxxx_xxxxxxxxxxxxxxxx`

---

## Step 2: Cấu hình Bot Settings (Optional nhưng Recommended)

### **2.1 Set Bot Command List**

Send to BotFather:
```
/setcommands
```

BotFather sẽ hỏi chọn bot, chọn `kinetix_arc_testnet_bot`

Paste các commands này:
```
swap - Swap tokens (e.g., /swap 1 USDC to cirBTC)
balance - Check wallet balance
history - View transaction history
status - Check bot quota status
help - Show help message
```

### **2.2 Set Bot Description**

Send:
```
/setdescription
```

Paste:
```
Kinetix Agentic Payment Layer Bot
Swap USDC, EURC, cirBTC on Arc Testnet
Powered by Circle Programmable Wallets
```

### **2.3 Set Bot Privacy**

Send:
```
/setprivacy
```

Choose: `Disable` (bot cần read messages to process swaps)

---

## Step 3: Thêm Biến Môi Trường

### **3.1 Update `.env.local`**

```bash
# Telegram Bot
TELEGRAM_BOT_TOKEN=7923456789:AAE-Xxxxxxxxxxx_xxxxxxxxxxxxxxxx
TELEGRAM_BOT_USERNAME=kinetix_arc_testnet_bot

# Circle (cũ, giữ nguyên)
CIRCLE_API_KEY=TEST_API_KEY:ac7923...
CIRCLE_ENTITY_SECRET=b97d2...
CIRCLE_WALLET_SET_ID=...
CIRCLE_WEBHOOK_SECRET=...
CIRCLE_BLOCKCHAIN=ARC-TESTNET

# Supabase (cũ, giữ nguyên)
NEXT_PUBLIC_SUPABASE_URL=https://ohc....supabase.co
SUPABASE_SERVICE_ROLE_KEY=eyJhbGc...
NEXT_PUBLIC_SUPABASE_ANON_KEY=eyJhbGc...

# Agent Session (để bot dùng)
AGENT_SESSION_KEY=sk_arc_telegram_bot_session_001
AGENT_ID=kinetix-telegram-bot
AGENT_WALLET_ID=wallet-arc-testnet-001

# Arc Testnet Token Contracts (MỚI)
ARC_USDC_CONTRACT=0x3600000000000000000000000000000000000000
ARC_EURC_CONTRACT=0x89B50855Aa3bE2F677cD6303Cec089B5F319D72a
ARC_CIRBTC_CONTRACT=0xf0C4a4CE82A5746AbAAd9425360Ab04fbBA432BF

# Bot Config
TELEGRAM_BOT_WEBHOOK_URL=http://localhost:3001/api/telegram-webhook
TELEGRAM_MAX_CONCURRENT_SWAPS=5
```

### **3.2 Verify Variables Loaded**

Tạo file `lib/config/telegram-config.ts`:

```typescript
// Verify tất cả variables
const requiredVars = [
  'TELEGRAM_BOT_TOKEN',
  'CIRCLE_API_KEY',
  'SUPABASE_SERVICE_ROLE_KEY',
  'ARC_USDC_CONTRACT',
  'ARC_EURC_CONTRACT',
  'ARC_CIRBTC_CONTRACT',
];

requiredVars.forEach(varName => {
  if (!process.env[varName]) {
    throw new Error(`Missing environment variable: ${varName}`);
  }
});

console.log('✅ All Telegram config variables loaded');
```

---

## Step 4: Test Bot Token

### **4.1 Simple cURL Test**

```bash
curl -X GET \
  "https://api.telegram.org/bot7923456789:AAE-Xxxxxxxxxxx_xxxxxxxxxxxxxxxx/getMe"
```

**Expected Response:**
```json
{
  "ok": true,
  "result": {
    "id": 7923456789,
    "is_bot": true,
    "first_name": "Kinetix",
    "username": "kinetix_arc_testnet_bot",
    "can_join_groups": true,
    "can_read_all_group_messages": false,
    "supports_inline_queries": false
  }
}
```

### **4.2 PowerShell Test**

```powershell
$token = "7923456789:AAE-Xxxxxxxxxxx_xxxxxxxxxxxxxxxx"
$url = "https://api.telegram.org/bot$token/getMe"

$response = Invoke-RestMethod -Uri $url -Method Get

if ($response.ok) {
    Write-Host "✅ Bot is connected!" -ForegroundColor Green
    Write-Host "Bot name: $($response.result.first_name)" -ForegroundColor Green
    Write-Host "Bot username: @$($response.result.username)" -ForegroundColor Green
} else {
    Write-Host "❌ Connection failed: $($response.description)" -ForegroundColor Red
}
```

---

## Step 5: Thêm Bot vào Group (Optional)

### **5.1 Open Bot Link**

```
https://t.me/kinetix_arc_testnet_bot
```

### **5.2 Start Chat**

Click "Start" button

### **5.3 Send Test Message**

```
/help
```

Bot sẽ respond (sau khi code được deploy)

---

## Troubleshooting

| Issue | Solution |
|-------|----------|
| **Invalid token** | Copy lại token từ BotFather, không có khoảng trắng |
| **Bot doesn't respond** | Webhook chưa được setup, xem Step 6 |
| **Bot is dead** | Stop bot process, restart với: `npm run bot` |
| **Permission denied** | Telegram API throttling, chờ 1-2 giây rồi retry |

---

## Next Steps

1. ✅ Lưu token vào `.env.local`
2. ✅ Setup biến environment từ Section 3.1
3. ✅ Test token với cURL/PowerShell
4. ✅ Deploy bot code (xem file tiếp theo)

---

**Status:** ✅ Bot Token Created  
**Next:** Deploy telegram-bot.ts
