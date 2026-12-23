// The Tier 1 scope gate through the REAL bot (initTelegramBot + bot.handleUpdate, fake Telegram
// API, real Redis session store): Telegraf's own matcher picks the handlers here, so these tests
// catch any disagreement between the gate and the handlers about which command a message is.
// Reproduced before the fix: "/redeem,x CODE" passed the gate and credited the ₦2,000 referral bonus.
import test, { before, after, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { startFakeTelegram } from './fake-telegram.js'
import { prisma } from './helpers.js'
import { LATER_TIER_FLAG, LATER_TIER_COMMANDS, NOT_AVAILABLE_BOT, commandName } from '../src/config/scope.js'

let tg, bot
const queued = []
before(async () => {
  tg = await startFakeTelegram()
  process.env.TELEGRAM_API_ROOT = tg.apiRoot
  const { initTelegramBot } = await import('../src/bot/telegram.js')
  bot = await initTelegramBot('123456:TEST-FAKE', undefined, { add: async (...args) => { queued.push(args) } })
})
after(async () => {
  tg.close()
  const { closeTelegrafSessionStore } = await import('../src/db/redis.js')
  await closeTelegrafSessionStore()
  await prisma.$disconnect()
})
afterEach(() => { delete process.env[LATER_TIER_FLAG] })

let seq = 0
const uniqueId = () => Number(`7${String(Date.now()).slice(-8)}${seq++ % 10}`)
async function telegramUser(balance = 0, extra = {}) {
  const id = uniqueId()
  const user = await prisma.user.create({ data: { telegramId: String(id), firstName: 'Gate', wallet: { create: { balance } }, ...extra } })
  return { from: { id, is_bot: false, first_name: 'Gate', language_code: 'en' }, user }
}

let updateId = 1
/** Send one message through the real bot; entityLength marks "/name" as Telegram does. */
async function send(from, text, entityLength) {
  const since = tg.sent.length
  await bot.handleUpdate({
    update_id: updateId++,
    message: {
      message_id: updateId, date: Math.floor(Date.now() / 1000), chat: { id: from.id, type: 'private' }, from, text,
      ...(entityLength ? { entities: [{ type: 'bot_command', offset: 0, length: entityLength }] } : {})
    }
  })
  return tg.sent.slice(since).filter(m => m.chatId === String(from.id)).map(m => m.text)
}

const SEPARATORS = [',', '-', '.', '!', ':', ';', '?', '/', '#', '\u00a0', '\n', '\t']
const capital = s => s[0].toUpperCase() + s.slice(1)

test('commandName reads the bot_command entity, so punctuation after the name cannot hide it', () => {
  assert.equal(commandName('/redeem,x CODE', [{ type: 'bot_command', offset: 0, length: 7 }]), 'redeem')
  assert.equal(commandName('/REDEEM@voltcore_bot x', [{ type: 'bot_command', offset: 0, length: 19 }]), 'redeem')
  assert.equal(commandName('/infer-now'), 'infer')
  assert.equal(commandName('/referral.'), 'referral')
  assert.equal(commandName('/inferx'), 'inferx', 'a different command is not mistaken for /infer')
  assert.equal(commandName('hi', [{ type: 'bold', offset: 0, length: 2 }]), null)
})

test('real bot, flag off: every gated command with punctuation, odd spacing or capitals is refused; no referral bonus', async () => {
  const referrerCode = `G${Date.now().toString(36).toUpperCase()}`
  await telegramUser(0, { referralCode: referrerCode })
  const { from, user } = await telegramUser(0)
  const ledgerBefore = await prisma.walletLedger.count({ where: { type: 'referral_bonus' } })
  const queuedBefore = queued.length

  for (const name of LATER_TIER_COMMANDS) {
    const cases = [
      [`/${name}`, name.length + 1],
      [`/${name}@voltcore_test_bot ${referrerCode}`, name.length + 1 + '@voltcore_test_bot'.length],
      ...SEPARATORS.map(sep => [`/${name}${sep}x ${referrerCode}`, name.length + 1]),
      [`/${name.toUpperCase()}`, name.length + 1],
      [`/${name.toUpperCase()},x ${referrerCode}`, name.length + 1],
      [`/${capital(name)} ${referrerCode}`, name.length + 1]
    ]
    for (const [text, len] of cases) {
      assert.deepEqual(await send(from, text, len), [NOT_AVAILABLE_BOT], JSON.stringify(text))
    }
  }

  const after = await prisma.user.findUnique({ where: { id: user.id }, include: { wallet: true } })
  assert.equal(after.referredBy, null, 'the referral code was never applied')
  assert.equal(after.wallet.balance, 0, 'no credit')
  assert.equal(await prisma.walletLedger.count({ where: { type: 'referral_bonus' } }), ledgerBefore, 'no referral_bonus ledger row')
  assert.equal(await prisma.referral.count({ where: { refereeId: user.id } }), 0)
  assert.equal(queued.length, queuedBefore, 'nothing was queued')
})

test('real bot, flag off: Tier 1 commands still reach their handlers', async () => {
  const { from } = await telegramUser(0)
  assert.match((await send(from, '/topup 10', 6)).join('\n'), /Minimum: ₦1,000/)
  assert.match((await send(from, '/balance', 8)).join('\n'), /₦/)
})

test('real bot: a stored "awaiting inference prompt" session cannot start inference once the flag is off', async () => {
  const { from, user } = await telegramUser(5000)
  process.env[LATER_TIER_FLAG] = 'true'
  assert.match((await send(from, '/infer', 6)).join('\n'), /Send me your prompt/, 'flag on: /infer reaches its handler and stores the flag')
  delete process.env[LATER_TIER_FLAG]
  const queuedBefore = queued.length
  assert.deepEqual(await send(from, 'please summarise this paragraph'), [], 'no inference reply')
  assert.equal(queued.length, queuedBefore, 'nothing was queued')
  assert.equal(await prisma.job.count({ where: { userId: user.id, jobType: 'inference' } }), 0, 'no inference job row')
})

test('real bot, flag on: the command refusal steps aside', async () => {
  const { from } = await telegramUser(0)
  process.env[LATER_TIER_FLAG] = 'true'
  const replies = await send(from, '/apikeys', 8)
  assert.equal(replies.length, 1)
  assert.notEqual(replies[0], NOT_AVAILABLE_BOT)
  assert.match(replies[0], /API keys/)
})
