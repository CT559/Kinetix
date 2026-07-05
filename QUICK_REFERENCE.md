# 🚀 Kinetix Telegram Bot — Quick Reference Card

## 📍 START HERE

Read files in this order:

1. **This file** (2 min) ← You are here
2. **KINETIX_TELEGRAM_BOT_MASTER.md** (5 min) - Overview
3. **TELEGRAM_SETUP.md** (5 min) - Create bot token
4. **TELEGRAM_BOT_INTEGRATION.md** (10 min) - Deploy

---

## ⚡ 15-Minute Quick Start

### **1. Create Bot Token (3 min)**

```
Telegram: @BotFather
/newbot
Name: Kinetix Agent Bot
Username: kinetix_arc_testnet_bot
↓ Copy token →
```

Add to `.env.local`:
```bash
TELEGRAM_BOT_TOKEN=7923456789:AAE-Xxxxxxxxxxx_xxxxxxxxxxxxxxxx
```

### **2. Add Token Contracts (2 min)**

```bash
# Copy to .env.local:
ARC_USDC_CONTRACT=0x3600000000000000000000000000000000000000
ARC_EURC_CONTRACT=0x89B50855Aa3bE2F677cD6303Cec089B5F319D72a
ARC_CIRBTC_CONTRACT=0xf0C4a4CE82A5746AbAAd9425360Ab04fbBA432BF

AGENT_SESSION_KEY=sk_arc_telegram_bot_session_001
AGENT_ID=kinetix-telegram-bot
TESTNET_MODE=true
```

### **3. Deploy Files (2 min)**

```bash
cp lib_config_tokens-arc.ts lib/config/tokens-arc.ts
cp app_agent_telegram-bot.ts app/agent/telegram-bot.ts
cp app_api_webhooks_circle_route.ts app/api/webhooks/circle/route.ts
npm install telegraf
```

### **4. Create Bot Session (3 min)**

Supabase Console → SQL Editor:

```sql
INSERT INTO agent_sessions (agent_id, wallet_id, session_key, allowed_tokens, max_swap_usd, daily_limit_usd, expires_at, revoked)
VALUES ('kinetix-telegram-bot', 'wallet-arc-testnet-001', 'sk_arc_telegram_bot_session_001', ARRAY['USDC', 'EURC', 'cirBTC'], 1000, 10000, NOW() + INTERVAL '1 year', false);
```

### **5. Start & Test (5 min)**

**Terminal 1:**
```bash
npm run dev
```

**Terminal 2:**
```bash
npm run bot
```

**Telegram:**
```
@kinetix_arc_testnet_bot
/swap 1 USDC to cirBTC
```

✅ Done!

---

## 🎯 What Each File Does

| File | Does What |
|------|-----------|
| **lib/config/tokens-arc.ts** | Stores token contracts + mapping functions |
| **app/agent/telegram-bot.ts** | Handles /swap commands + quota checks |
| **app/api/webhooks/circle/route.ts** | Detects token + updates status ⭐ NEW |
| **TELEGRAM_SETUP.md** | How to create bot with BotFather |
| **TELEGRAM_BOT_INTEGRATION.md** | Full deployment walkthrough |

---

## 💎 Key Features

```
✨ /swap 1 USDC to cirBTC
   ↓ Auto-parse → Validate → Check quota
✨ Bot calls Circle API
   ↓ Execute on Arc Testnet
✨ Webhook detects token from contract
   ↓ 0x3600... = USDC (auto-detected!)
✨ Status updates → CONFIRMED
✨ Dashboard Volume % increases 📈
```

---

## 🔑 Key Contract Addresses

```
USDC  → 0x3600000000000000000000000000000000000000
EURC  → 0x89B50855Aa3bE2F677cD6303Cec089B5F319D72a
cirBTC → 0xf0C4a4CE82A5746AbAAd9425360Ab04fbBA432BF
```

---

## 📊 Data Flow

```
User: /swap 1 USDC to cirBTC
  ↓ [Bot Parses]
Parse: { amount: 1, from: 'USDC', to: 'cirBTC' }
  ↓ [Bot Validates]
Valid: ✅ Different tokens, quota available
  ↓ [Bot Creates DB Record]
Database: INSERT INTO automated_swaps (status: PENDING)
  ↓ [Bot Calls Circle]
Circle: Execute swap on Arc
  ↓ [Webhook Receives]
Webhook: POST /api/webhooks/circle
  ↓ [Webhook Detects Token]
Token: 0x3600... → USDC (auto-detected)
  ↓ [Webhook Updates]
Database: UPDATE automated_swaps (status: CONFIRMED)
  ↓ [Dashboard Updates]
Dashboard: Volume % increases ✅
```

---

## ⚙️ Configuration Map

```
.env.local
├─ TELEGRAM_BOT_TOKEN         ← BotFather token
├─ ARC_USDC_CONTRACT          ← 0x3600...
├─ ARC_EURC_CONTRACT          ← 0x89B5...
├─ ARC_CIRBTC_CONTRACT        ← 0xf0C4...
├─ AGENT_SESSION_KEY          ← sk_arc_telegram_bot...
├─ AGENT_ID                   ← kinetix-telegram-bot
└─ TESTNET_MODE               ← true

agent_sessions (Database)
├─ id                         ← UUID
├─ agent_id                   ← kinetix-telegram-bot
├─ session_key                ← sk_arc_telegram_bot...
├─ allowed_tokens             ← ['USDC','EURC','cirBTC']
├─ max_swap_usd               ← 1000
├─ daily_limit_usd            ← 10000
└─ used_today_usd             ← 0 (increments with swaps)
```

---

## 🧪 Testing Commands

```
Telegram: @kinetix_arc_testnet_bot

/start
→ Welcome message

/help
→ Command list

/quota
→ 0.0% ($0 / $10,000)

/swap 1 USDC to cirBTC
→ ✅ Swap Submitted Successfully
  From: 1.00 🇺🇸 USDC
  To: ~0.93 🪙 cirBTC
  Status: ⏳ Processing

/history
→ Recent swaps

/swap 0.05 cirBTC to EURC
→ (Another swap)
```

---

## ✅ Success Indicators

When working correctly, you should see:

1. ✅ Bot responds to `/swap` instantly
2. ✅ Swap record created in DB (status: PENDING)
3. ✅ Circle webhook fires
4. ✅ Token auto-detected (USDC/EURC/cirBTC)
5. ✅ Status updates to CONFIRMED
6. ✅ Transaction visible in dashboard
7. ✅ Volume % increases
8. ✅ Session quota decrements

If all 8 ✅ → **Everything works!** 🎉

---

## 🐛 Quick Fixes

| Problem | Fix |
|---------|-----|
| Bot not responding | Check TELEGRAM_BOT_TOKEN in .env |
| Swap not creating | Verify agent_sessions record exists |
| Token shows blank | Webhook needs tokenAddress in payload |
| Volume not updating | Check swap status = CONFIRMED |
| 401 error | Verify X-Session-Key header matches |

---

## 📞 Need Help?

1. **Setup issues:** Read TELEGRAM_SETUP.md
2. **Deployment issues:** Read TELEGRAM_BOT_INTEGRATION.md
3. **Code questions:** Comments in .ts files
4. **Troubleshooting:** Section at end of TELEGRAM_BOT_INTEGRATION.md

---

## 🚀 Next Steps After Deploy

✅ Bot working locally? Now:

1. Test all 5 commands (/start, /help, /quota, /swap, /history)
2. Verify database records
3. Check webhook token detection
4. Verify dashboard updates
5. Deploy to production (use webhook instead of polling)
6. Monitor logs + performance

---

## 📝 Files Checklist

- [ ] `lib/config/tokens-arc.ts` copied to `lib/config/`
- [ ] `app/agent/telegram-bot.ts` copied to `app/agent/`
- [ ] `app/api/webhooks/circle/route.ts` copied to `app/api/webhooks/`
- [ ] `.env.local` updated with all variables
- [ ] Bot session created in database
- [ ] `npm install telegraf` executed
- [ ] Test commands sent to bot

---

## 📊 Architecture at a Glance

```
┌─────────────────────────────────────────────────────────┐
│                   Telegram User                          │
│                  /swap 1 USDC to cirBTC                  │
└────────────┬────────────────────────────────────────────┘
             │
             ↓
┌─────────────────────────────────────────────────────────┐
│          telegram-bot.ts (lib/config/tokens-arc)         │
│  Parse → Validate → Check quota → Create record         │
└────────────┬────────────────────────────────────────────┘
             │
             ↓
┌─────────────────────────────────────────────────────────┐
│                   Circle SDK (Arc)                       │
│               Execute swap on-chain                      │
└────────────┬────────────────────────────────────────────┘
             │
             ↓
┌─────────────────────────────────────────────────────────┐
│       Webhook (app/api/webhooks/circle/route.ts)        │
│  Detect token from contract → Update status             │
└────────────┬────────────────────────────────────────────┘
             │
             ↓
┌─────────────────────────────────────────────────────────┐
│              Database + Dashboard                        │
│          Volume % updates automatically! ✅            │
└─────────────────────────────────────────────────────────┘
```

---

**Ready? Start with:** KINETIX_TELEGRAM_BOT_MASTER.md

**Questions? Check:** TELEGRAM_BOT_INTEGRATION.md Troubleshooting

**Status:** ✅ Production Ready 🚀
