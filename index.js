import { config } from 'dotenv'
config()
import http from 'http'
import { bot } from './src/bot.js'
import { startWatchdog } from './src/lib/watchdog.js'

export const PORT = process.env.PORT || 3000

// keeps the server alive and allows it to constantly ping the bot
http
  .createServer((req, res) => {
    res.writeHead(200)
    res.end('Dax lives')
  })
  .listen(PORT, () => {
    console.log(`Dax is live on port ${PORT}`)
  })
bot.launch().catch((err) => {
  console.error('launch failed:', err.message)
  setTimeout(() => process.exit(1), 10_000)
})
console.log('dax is online')
startWatchdog(bot, Number(process.env.OwnerId))
process.once('SIGINT', () => bot.stop('SIGINT'))
process.once('SIGTERM', () => bot.stop('SIGTERM'))
