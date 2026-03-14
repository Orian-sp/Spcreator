require('dotenv').config();
const { Client, GatewayIntentBits, REST, Routes, SlashCommandBuilder } = require('discord.js');
const express = require('express');
const fs      = require('fs');
const path    = require('path');

const TOKEN      = process.env.BOT_TOKEN;
const CLIENT_ID  = process.env.CLIENT_ID;
const GUILD_ID   = process.env.GUILD_ID;
const API_SECRET = process.env.API_SECRET;
const PORT       = process.env.PORT || 3000;

// ── Persistent storage ────────────────────────────────────────────────────────
const STORE_FILE = path.join(__dirname, 'keys.json');

function loadStore() {
  try {
    if (fs.existsSync(STORE_FILE))
      return JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
  } catch {}
  return { keys: {} };
}

function saveStore(data) {
  try { fs.writeFileSync(STORE_FILE, JSON.stringify(data, null, 2), 'utf8'); } catch {}
}

let store = loadStore();

// ── Helpers ───────────────────────────────────────────────────────────────────
const CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function genKey() {
  const seg = () => Array.from({ length: 4 }, () => CHARS[Math.floor(Math.random() * CHARS.length)]).join('');
  return `${seg()}-${seg()}-${seg()}-${seg()}`;
}
function fmtRemaining(secs) {
  if (secs > 86400) return `${Math.floor(secs / 86400)}d ${Math.floor((secs % 86400) / 3600)}h`;
  if (secs > 3600)  return `${Math.floor(secs / 3600)}h ${Math.floor((secs % 3600) / 60)}m`;
  return `${Math.floor(secs / 60)}m`;
}
function authCheck(req, res) {
  if (req.headers['x-api-secret'] !== API_SECRET) {
    res.status(401).json({ error: 'Unauthorized' });
    return false;
  }
  return true;
}

// ── Express API (called by Electron app) ──────────────────────────────────────
const api = express();
api.use(express.json());

// GET /keys — return all keys
api.get('/keys', (req, res) => {
  if (!authCheck(req, res)) return;
  res.json({ keys: store.keys });
});

// PUT /keys — overwrite all keys and persist
api.put('/keys', (req, res) => {
  if (!authCheck(req, res)) return;
  store.keys = req.body.keys || {};
  saveStore(store);
  res.json({ ok: true });
});

api.listen(PORT, () => console.log(`API running on port ${PORT}`));

// ── Discord bot ───────────────────────────────────────────────────────────────
const client = new Client({ intents: [GatewayIntentBits.Guilds] });

const commands = [
  new SlashCommandBuilder()
    .setName('genkey')
    .setDescription('Generate a new key')
    .addIntegerOption(o => o.setName('days').setDescription('Expiry in days (omit for lifetime)').setRequired(false)),

  new SlashCommandBuilder()
    .setName('revokekey')
    .setDescription('Revoke a key')
    .addStringOption(o => o.setName('key').setDescription('Key to revoke').setRequired(true)),

  new SlashCommandBuilder()
    .setName('transferkey')
    .setDescription('Unlock a key from its current machine')
    .addStringOption(o => o.setName('key').setDescription('Key to transfer').setRequired(true)),

  new SlashCommandBuilder()
    .setName('keyinfo')
    .setDescription('Get info about a key')
    .addStringOption(o => o.setName('key').setDescription('Key to look up').setRequired(true)),

  new SlashCommandBuilder()
    .setName('listkeys')
    .setDescription('List all keys (owner only)'),
].map(c => c.toJSON());

client.once('ready', async () => {
  console.log(`Bot ready: ${client.user.tag}`);
  const rest = new REST({ version: '10' }).setToken(TOKEN);
  await rest.put(Routes.applicationGuildCommands(CLIENT_ID, GUILD_ID), { body: commands });
  console.log('Slash commands registered');
});

client.on('interactionCreate', async interaction => {
  if (!interaction.isChatInputCommand()) return;
  const { commandName } = interaction;

  if (commandName === 'genkey') {
    const days = interaction.options.getInteger('days');
    const key  = genKey();
    store.keys[key] = {
      type:       days ? `${days}d` : 'lifetime',
      expires:    days ? new Date(Date.now() + days * 86400000).toISOString() : null,
      revoked:    false,
      created:    new Date().toISOString(),
      machine_id: null,
      last_seen:  null,
    };
    saveStore(store);
    await interaction.reply({
      content: `✅ Key generated:\n\`${key}\`\nType: **${store.keys[key].type}**`,
      ephemeral: true
    });
  }

  else if (commandName === 'revokekey') {
    const key = interaction.options.getString('key').trim().toUpperCase();
    if (!store.keys[key]) return interaction.reply({ content: '❌ Key not found.', ephemeral: true });
    store.keys[key].revoked = true;
    saveStore(store);
    await interaction.reply({ content: `🚫 Key \`${key}\` revoked.`, ephemeral: true });
  }

  else if (commandName === 'transferkey') {
    const key = interaction.options.getString('key').trim().toUpperCase();
    if (!store.keys[key]) return interaction.reply({ content: '❌ Key not found.', ephemeral: true });
    delete store.keys[key].machine_id;
    delete store.keys[key].first_used;
    saveStore(store);
    await interaction.reply({ content: `🔄 Key \`${key}\` unlocked from its machine.`, ephemeral: true });
  }

  else if (commandName === 'keyinfo') {
    const key  = interaction.options.getString('key').trim().toUpperCase();
    const info = store.keys[key];
    if (!info) return interaction.reply({ content: '❌ Key not found.', ephemeral: true });
    const secs   = info.expires ? (new Date(info.expires) - new Date()) / 1000 : null;
    const status = info.revoked ? '🚫 Revoked' : secs !== null && secs <= 0 ? '⏰ Expired' : '✅ Active';
    await interaction.reply({
      content: [
        `**Key:** \`${key}\``,
        `**Status:** ${status}`,
        `**Type:** ${info.type}`,
        `**Machine:** ${info.machine_id || 'Not activated'}`,
        `**Expires:** ${info.expires ? fmtRemaining(Math.max(0, secs)) : '∞ Lifetime'}`,
        `**Last seen:** ${info.last_seen || '—'}`,
      ].join('\n'),
      ephemeral: true
    });
  }

  else if (commandName === 'listkeys') {
    const lines = Object.entries(store.keys).map(([k, v]) => {
      const secs = v.expires ? (new Date(v.expires) - new Date()) / 1000 : null;
      const st   = v.revoked ? '🚫' : secs !== null && secs <= 0 ? '⏰' : '✅';
      return `${st} \`${k}\` — ${v.type} — ${v.machine_id ? 'locked' : 'free'}`;
    });
    const msg = lines.length ? lines.join('\n') : 'No keys yet.';
    // Split into chunks if over Discord's 2000 char limit
    for (let i = 0; i < msg.length; i += 2000) {
      await interaction.reply({ content: msg.slice(i, i + 2000), ephemeral: true });
    }
  }
});

client.login(TOKEN);
