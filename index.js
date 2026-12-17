require('dotenv').config();
const fs = require('fs');
const path = require('path');
const http = require('http');
const {
  Client,
  GatewayIntentBits,
  PermissionFlagsBits,
  ChannelType,
  SlashCommandBuilder,
  EmbedBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  REST,
  Routes,
} = require('discord.js');

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildMessageReactions,
    GatewayIntentBits.MessageContent,
  ],
});

// استخدام مسار التخزين الدائم /data عند توفره (مثل Fly.io Volume)، وإلا المجلد الحالي
const PERSISTENT_DIR = process.env.DATA_DIR || (fs.existsSync('/data') ? '/data' : __dirname);
if (!fs.existsSync(PERSISTENT_DIR)) {
  fs.mkdirSync(PERSISTENT_DIR, { recursive: true });
}

function resolveDataFilePath(filename) {
  const targetPath = path.join(PERSISTENT_DIR, filename);
  const legacyPath = path.join(__dirname, filename);

  if (PERSISTENT_DIR !== __dirname && !fs.existsSync(targetPath) && fs.existsSync(legacyPath)) {
    try {
      fs.copyFileSync(legacyPath, targetPath);
      console.log(`[DATA] Migrated ${legacyPath} -> ${targetPath}`);
    } catch (err) {
      console.error(`[DATA] Failed migrating ${filename}:`, err);
    }
  }
  return targetPath;
}

const GIVEAWAYS_FILE = resolveDataFilePath('giveaways.json');
const TICKETS_FILE = resolveDataFilePath('tickets.json');
const STREAK_FILE = resolveDataFilePath('streak.json');
const WARNINGS_FILE = resolveDataFilePath('warnings.json');

const TICKET_PANEL_CHANNEL_NAME = '🎫・𝐓𝐢𝐜𝐤𝐞𝐭・🎫';
const TICKETS_CONTAINER_NAME = '╭・🎫・『 𝐓𝐈𝐂𝐊𝐄𝐓𝐒 』';
const STREAK_CHANNEL_NAME = '🔥・الستريك・🔥';
const EVENT_ROLE_NAME = 'event creators';
const STAFF_ROLE_NAME = 'staff';

const MAX_LEVEL = 100;
const DAY_MS = 24 * 60 * 60 * 1000;
const STREAK_GRACE_MS = 48 * 60 * 60 * 1000;
const XP_COOLDOWN_MS = 15 * 1000;

const activeTimers = new Map();
const xpCooldowns = new Map();
const streakBoardTimers = new Map();
const msgAsBotChannels = new Map();
const pendingGiveawaySetups = new Map();

process.on('unhandledRejection', (err) => {
  console.error('Unhandled Promise Rejection:', err);
});

process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err);
});

client.on('error', (err) => {
  console.error('Discord Client Error:', err);
});

const PORT = process.env.PORT || 3000;
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('AlaaDev Bot is alive!');
});

server.on('error', (err) => {
  console.error('HTTP Server Error:', err);
});

server.listen(PORT, () => {
  console.log(`Health check server listening on port ${PORT}`);
});

function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tempPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tempPath, filePath);
}

async function safeReply(interaction, options) {
  try {
    const payload = typeof options === 'string' ? { content: options } : { ...options };
    if (payload.ephemeral) {
      payload.flags = MessageFlags.Ephemeral;
      delete payload.ephemeral;
    }

    if (interaction.replied || interaction.deferred) {
      return await interaction.followUp(payload);
    }
    return await interaction.reply(payload);
  } catch (err) {
    if (err?.code === 10062 || err?.code === 40060) return null;
    console.error('safeReply error:', err);
    return null;
  }
}

function hasEventCreatorRole(interaction) {
  if (!interaction.member || !interaction.member.roles) return false;
  if (interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) return true;
  if (Array.isArray(interaction.member.roles)) {
    const roleMap = new Map(
      interaction.member.roles.map((id) => [id, interaction.guild?.roles.cache.get(id)])
    );
    return [...roleMap.values()].some(
      (role) => role && role.name.trim().toLowerCase() === EVENT_ROLE_NAME
    );
  }
  return interaction.member.roles.cache.some(
    (role) => role.name.trim().toLowerCase() === EVENT_ROLE_NAME
  );
}

function canManageGiveaway(interaction) {
  if (!interaction.member || !interaction.guild) return false;
  if (interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) return true;
  if (interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) return true;
  return hasEventCreatorRole(interaction);
}

function canCloseTicket(member, guild) {
  if (!member || !guild) return false;
  if (member.permissions?.has(PermissionFlagsBits.Administrator)) return true;

  const staffRole = guild.roles.cache.find(
    (r) => r.name.trim().toLowerCase() === STAFF_ROLE_NAME
  );

  if (!staffRole) {
    return member.permissions?.has(PermissionFlagsBits.ManageChannels) || false;
  }

  return member.roles.highest.comparePositionTo(staffRole) >= 0;
}

// ================= Gemini AI Integration =================

async function askAI(promptText) {
  const apiKey =
    process.env.AI_API_KEY || process.env.GEMINI_API_KEY || process.env.OPENAI_API_KEY;
  if (!apiKey) {
    return 'مفتاح Gemini API غير مضبوط بعد (`AI_API_KEY`). أضفه في Secrets على Fly.io وأعد النشر.';
  }

  const provider = (
    process.env.AI_PROVIDER ||
    (apiKey.startsWith('AIza') ? 'gemini' : 'openai')
  ).toLowerCase();

  const systemInstruction =
    'أنت مساعد ذكي داخل سيرفر ديسكورد. أجب بوضوح واختصار ومباشرة وبنبرة ودية طبيعية. خاطب المستخدم بلقب "يا مولاي السلطان" عند الملاءمة.';

  try {
    if (provider === 'gemini') {
      const model = process.env.AI_MODEL || 'gemini-2.5-flash';
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;

      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemInstruction }] },
          contents: [{ role: 'user', parts: [{ text: promptText }] }],
        }),
      });

      if (!res.ok) {
        const errText = await res.text();
        console.error('Gemini API error:', res.status, errText);
        return `حصل خطأ من خدمة Gemini (${res.status}).`;
      }

      const data = await res.json();
      const replyText =
        data?.candidates?.[0]?.content?.parts
          ?.map((p) => p.text)
          .filter(Boolean)
          .join('\n')
          .trim() || 'لم أتمكن من صياغة رد الآن.';

      return replyText.slice(0, 1950);
    }

    const baseUrl =
      process.env.AI_BASE_URL ||
      (provider === 'groq'
        ? 'https://api.groq.com/openai/v1/chat/completions'
        : 'https://api.openai.com/v1/chat/completions');
    const model =
      process.env.AI_MODEL ||
      (provider === 'groq' ? 'llama-3.3-70b-versatile' : 'gpt-4o-mini');

    const res = await fetch(baseUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: systemInstruction },
          { role: 'user', content: promptText },
        ],
      }),
    });

    if (!res.ok) {
      const errText = await res.text();
      console.error('AI API error:', res.status, errText);
      return `حصل خطأ من خدمة AI (${res.status}).`;
    }

    const data = await res.json();
    const replyText =
      data?.choices?.[0]?.message?.content?.trim() || 'لم أتمكن من صياغة رد الآن.';
    return replyText.slice(0, 1950);
  } catch (err) {
    console.error('askAI network error:', err);
    return 'تعذر الاتصال بخدمة AI حالياً، حاول مرة أخرى بعد قليل.';
  }
}

// ================= Streak & 100-Level System =================

function xpRequiredForLevel(level) {
  if (level <= 1) return 0;
  const clamped = Math.min(MAX_LEVEL, Math.max(2, level));
  return Math.round(100 * Math.pow(clamped - 1, 1.35));
}

function totalXpForLevel(level) {
  let sum = 0;
  for (let l = 2; l <= Math.min(MAX_LEVEL, level); l++) {
    sum += xpRequiredForLevel(l);
  }
  return sum;
}

function calculateLevelFromXp(xp) {
  let level = 1;
  while (level < MAX_LEVEL && xp >= totalXpForLevel(level + 1)) {
    level++;
  }
  return level;
}

function getDayKey(timestamp = Date.now()) {
  const d = new Date(timestamp);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function resolveCuteEmoji(guild) {
  const custom = guild?.emojis?.cache?.find(
    (e) => e.name && e.name.toLowerCase() === 'alaathecute'
  );
  return custom ? custom.toString() : ':AlaatheCute:';
}

async function sendStreakMilestoneMessage(guild, userId, streakDays) {
  if (!guild) return;
  const streakChannel = guild.channels.cache.find(
    (ch) => ch.type === ChannelType.GuildText && ch.name.trim() === STREAK_CHANNEL_NAME
  );
  if (!streakChannel) return;

  const cuteEmoji = resolveCuteEmoji(guild);
  const text = `مبروك <@${userId}>! وصلت الى ${streakDays} يوم ستريك متواصل في سيرفر ${guild.name} استمر على هذا الشكل ${cuteEmoji}`;
  await streakChannel.send({ content: text }).catch((err) => {
    console.error('Failed to send streak milestone message:', err);
  });
}

function ensureStreakFileExists() {
  if (!fs.existsSync(STREAK_FILE)) {
    const initial = { guilds: {} };
    atomicWriteJson(STREAK_FILE, initial);
    console.log(`[STREAK] Initialized fresh ${STREAK_FILE}`);
  }
}

function loadStreakData() {
  ensureStreakFileExists();
  try {
    const raw = fs.readFileSync(STREAK_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      guilds: parsed.guilds && typeof parsed.guilds === 'object' ? parsed.guilds : {},
    };
  } catch (err) {
    console.error('[ERROR] Failed to parse streak.json:', err);
    return { guilds: {} };
  }
}

function saveStreakData(data) {
  try {
    atomicWriteJson(STREAK_FILE, data);
  } catch (err) {
    console.error('Failed to save streak.json:', err);
  }
}

function loadWarnings() {
  if (!fs.existsSync(WARNINGS_FILE)) {
    return { guilds: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(WARNINGS_FILE, 'utf8'));
    return {
      guilds: parsed.guilds && typeof parsed.guilds === 'object' ? parsed.guilds : {},
    };
  } catch {
    return { guilds: {} };
  }
}

function saveWarnings(data) {
  try {
    atomicWriteJson(WARNINGS_FILE, data);
  } catch (err) {
    console.error('Failed to save warnings.json:', err);
  }
}

function ensureMemberStreakRecord(guildStore, userId, username = 'Member', now = Date.now()) {
  if (!guildStore.users) {
    guildStore.users = {};
  }
  if (!guildStore.users[userId]) {
    guildStore.users[userId] = {
      username,
      xp: 0,
      level: 1,
      streak: 0,
      bestStreak: 0,
      messages: 0,
      lastActiveAt: null,
      lastStreakDay: null,
      lastAnnouncedStreak: 0,
      joinedAt: now,
    };
  } else {
    if (username) guildStore.users[userId].username = username;
    if (typeof guildStore.users[userId].lastAnnouncedStreak !== 'number') {
      guildStore.users[userId].lastAnnouncedStreak = 0;
    }
    if (typeof guildStore.users[userId].bestStreak !== 'number') {
      guildStore.users[userId].bestStreak = guildStore.users[userId].streak || 0;
    }
  }
  return guildStore.users[userId];
}

async function seedAllGuildMembers(guild) {
  if (!guild) return;
  const data = loadStreakData();
  if (!data.guilds[guild.id]) {
    data.guilds[guild.id] = { boardMessageId: null, users: {} };
  }

  const members = await guild.members.fetch().catch(() => null);
  let changed = false;

  if (members) {
    for (const [, member] of members) {
      if (member.user?.bot) continue;
      const before = Boolean(data.guilds[guild.id].users?.[member.id]);
      ensureMemberStreakRecord(data.guilds[guild.id], member.id, member.user.username);
      if (!before) changed = true;
    }
  }

  if (changed) {
    saveStreakData(data);
  }
}

function buildStreakBoardEmbed(guild, guildStore) {
  const usersArr = Object.entries(guildStore.users || {}).map(([userId, info]) => ({
    userId,
    ...info,
    level: calculateLevelFromXp(info.xp || 0),
  }));

  usersArr.sort((a, b) => {
    if ((b.xp || 0) !== (a.xp || 0)) return (b.xp || 0) - (a.xp || 0);
    return (b.streak || 0) - (a.streak || 0);
  });

  const top15 = usersArr.slice(0, 15);
  const medals = ['🥇', '🥈', '🥉'];

  const lines =
    top15.length > 0
      ? top15.map((u, idx) => {
          const prefix = medals[idx] || `**#${idx + 1}**`;
          const nextLvl = Math.min(MAX_LEVEL, u.level + 1);
          const nextXp = totalXpForLevel(nextLvl);
          const lvlLabel =
            u.level >= MAX_LEVEL
              ? `لفل **100 (MAX)**`
              : `لفل **${u.level}**/${MAX_LEVEL} *(${u.xp}/${nextXp} XP)*`;
          return `${prefix} <@${u.userId}> — 🔥 **${u.streak || 0}** ستريك | ${lvlLabel} | 💬 ${u.messages || 0}`;
        })
      : ['لا يوجد تفاعل مسجل بعد. ابدأ التفاعل في السيرفر لتصعد من لفل 1 إلى 100!'];

  return new EmbedBuilder()
    .setTitle('🔥 نظام الستريك والتلفيل (1 - 100)')
    .setColor(0xff6b00)
    .setDescription(
      'يتحدث هذا اللوح تلقائياً مع تفاعل الأعضاء في السيرفر.\n' +
        'كل لفل يتطلب مجهوداً وتفاعلاً أكبر من الذي قبله حتى **اللفل 100**.\n\n' +
        lines.join('\n')
    )
    .setFooter({
      text: `${guild.name} • إجمالي الأعضاء المسجلين: ${usersArr.length}`,
      iconURL: guild.iconURL() || undefined,
    })
    .setTimestamp();
}

async function findExistingStreakBoardMessage(streakChannel) {
  const recentMessages = await streakChannel.messages.fetch({ limit: 50 }).catch(() => null);
  if (!recentMessages) return null;

  return (
    recentMessages.find(
      (msg) =>
        msg.author?.id === client.user?.id &&
        msg.embeds.some(
          (emb) => emb.title && emb.title.includes('نظام الستريك والتلفيل')
        )
    ) || null
  );
}

async function updateStreakChannelBoard(guild) {
  if (!guild) return;
  const streakChannel = guild.channels.cache.find(
    (ch) => ch.type === ChannelType.GuildText && ch.name.trim() === STREAK_CHANNEL_NAME
  );
  if (!streakChannel) return;

  const data = loadStreakData();
  if (!data.guilds[guild.id]) {
    data.guilds[guild.id] = { boardMessageId: null, users: {} };
  }
  const guildStore = data.guilds[guild.id];
  const embed = buildStreakBoardEmbed(guild, guildStore);

  let boardMsg = null;

  if (guildStore.boardMessageId) {
    boardMsg = await streakChannel.messages.fetch(guildStore.boardMessageId).catch(() => null);
  }

  if (!boardMsg) {
    boardMsg = await findExistingStreakBoardMessage(streakChannel);
    if (boardMsg && guildStore.boardMessageId !== boardMsg.id) {
      guildStore.boardMessageId = boardMsg.id;
      saveStreakData(data);
    }
  }

  if (boardMsg) {
    await boardMsg.edit({ embeds: [embed] }).catch(() => null);
  } else {
    const sent = await streakChannel.send({ embeds: [embed] }).catch(() => null);
    if (sent) {
      guildStore.boardMessageId = sent.id;
      saveStreakData(data);
    }
  }
}

function scheduleStreakBoardUpdate(guild) {
  if (!guild) return;
  if (streakBoardTimers.has(guild.id)) {
    clearTimeout(streakBoardTimers.get(guild.id));
  }
  const timer = setTimeout(() => {
    streakBoardTimers.delete(guild.id);
    updateStreakChannelBoard(guild).catch((err) =>
      console.error('Streak board update error:', err)
    );
  }, 4000);
  streakBoardTimers.set(guild.id, timer);
}

async function recordMemberActivity(guild, user, { xpGain = 15, countMessage = true } = {}) {
  if (!guild || !user || user.bot) return null;

  const now = Date.now();
  const todayKey = getDayKey(now);
  const yesterdayKey = getDayKey(now - DAY_MS);

  const data = loadStreakData();
  if (!data.guilds[guild.id]) {
    data.guilds[guild.id] = { boardMessageId: null, users: {} };
  }
  const guildStore = data.guilds[guild.id];
  const record = ensureMemberStreakRecord(guildStore, user.id, user.username, now);

  const prevLevel = calculateLevelFromXp(record.xp || 0);
  const currentStreak = Number(record.streak || 0);
  let streakIncreased = false;

  if (!record.lastStreakDay) {
    record.streak = currentStreak > 0 ? currentStreak : 1;
    record.lastStreakDay = todayKey;
    if (record.streak === 1 && record.lastAnnouncedStreak === 0) {
      streakIncreased = true;
    }
  } else if (record.lastStreakDay === todayKey) {
    // نفس اليوم
  } else if (
    record.lastStreakDay === yesterdayKey ||
    (record.lastActiveAt && now - record.lastActiveAt <= STREAK_GRACE_MS)
  ) {
    record.streak = currentStreak + 1;
    record.lastStreakDay = todayKey;
    streakIncreased = true;
  } else {
    record.streak = 1;
    record.lastStreakDay = todayKey;
    if (record.lastAnnouncedStreak !== 1) {
      streakIncreased = true;
    }
  }

  if ((record.streak || 0) > (record.bestStreak || 0)) {
    record.bestStreak = record.streak;
  }

  const streakBonus = Math.min(10, Math.floor((record.streak || 1) / 3));
  record.xp = (record.xp || 0) + xpGain + streakBonus;
  if (countMessage) {
    record.messages = (record.messages || 0) + 1;
  }
  record.lastActiveAt = now;

  const newLevel = calculateLevelFromXp(record.xp);
  record.level = newLevel;

  const shouldAnnounceStreak =
    streakIncreased &&
    record.streak > 0 &&
    record.lastAnnouncedStreak !== record.streak;

  if (shouldAnnounceStreak) {
    record.lastAnnouncedStreak = record.streak;
  }

  saveStreakData(data);
  scheduleStreakBoardUpdate(guild);

  if (shouldAnnounceStreak) {
    await sendStreakMilestoneMessage(guild, user.id, record.streak);
  }

  return {
    record,
    prevLevel,
    newLevel,
    leveledUp: newLevel > prevLevel,
  };
}

// ================= Giveaways & Tickets Helpers =================

function loadGiveaways() {
  if (!fs.existsSync(GIVEAWAYS_FILE)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(GIVEAWAYS_FILE, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveGiveaways(list) {
  try {
    atomicWriteJson(GIVEAWAYS_FILE, list);
  } catch (err) {
    console.error('Failed to save giveaways.json:', err);
  }
}

function loadTicketsData() {
  if (!fs.existsSync(TICKETS_FILE)) {
    return { panels: {}, openTickets: {} };
  }
  try {
    const data = JSON.parse(fs.readFileSync(TICKETS_FILE, 'utf8'));
    return {
      panels: data.panels && typeof data.panels === 'object' ? data.panels : {},
      openTickets: data.openTickets && typeof data.openTickets === 'object' ? data.openTickets : {},
    };
  } catch {
    return { panels: {}, openTickets: {} };
  }
}

function saveTicketsData(data) {
  try {
    atomicWriteJson(TICKETS_FILE, data);
  } catch (err) {
    console.error('Failed to save tickets.json:', err);
  }
}

async function ensureTicketPanels() {
  const ticketsData = loadTicketsData();
  let changed = false;

  for (const [, guild] of client.guilds.cache) {
    const targetChannel = guild.channels.cache.find(
      (ch) =>
        ch.type === ChannelType.GuildText &&
        ch.name.trim() === TICKET_PANEL_CHANNEL_NAME.trim()
    );
    if (!targetChannel) continue;

    const existingMsgId = ticketsData.panels[guild.id];
    if (existingMsgId) {
      const existingMsg = await targetChannel.messages.fetch(existingMsgId).catch(() => null);
      if (existingMsg) continue;
    }

    const recentMessages = await targetChannel.messages.fetch({ limit: 15 }).catch(() => null);
    const alreadyHasPanel = recentMessages?.some(
      (msg) =>
        msg.author?.id === client.user.id &&
        msg.embeds.some((emb) => emb.title && emb.title.includes('Support & Tickets'))
    );
    if (alreadyHasPanel) continue;

    const panelEmbed = new EmbedBuilder()
      .setTitle('🎫 Support & Tickets')
      .setColor(0x5865f2)
      .setDescription(
        'يمكنك فتح تيكت لاغراض مثل:\n' +
          '• محادثة علاء\n' +
          '• تقديم ادارة\n' +
          '• حل مشكلة معينة\n' +
          '• وهكذا\n\n' +
          'Click the button below to open a private ticket.'
      );

    const openButton = new ButtonBuilder()
      .setCustomId('ticket_open')
      .setLabel('Open Ticket')
      .setEmoji('🎫')
      .setStyle(ButtonStyle.Primary);

    const row = new ActionRowBuilder().addComponents(openButton);

    const sent = await targetChannel
      .send({
        embeds: [panelEmbed],
        components: [row],
      })
      .catch((err) => {
        console.error('Failed to send ticket panel:', err);
        return null;
      });

    if (sent) {
      ticketsData.panels[guild.id] = sent.id;
      changed = true;
    }
  }

  if (changed) {
    saveTicketsData(ticketsData);
  }
}

async function getOrCreateTicketsCategory(guild, permissionOverwrites) {
  const existingCategory = guild.channels.cache.find(
    (ch) =>
      ch.type === ChannelType.GuildCategory &&
      ch.name.trim() === TICKETS_CONTAINER_NAME.trim()
  );
  if (existingCategory) return existingCategory;

  const existingTextChannel = guild.channels.cache.find(
    (ch) =>
      ch.type === ChannelType.GuildText &&
      ch.name.trim() === TICKETS_CONTAINER_NAME.trim()
  );
  if (existingTextChannel && existingTextChannel.parent) {
    return existingTextChannel.parent;
  }

  return guild.channels
    .create({
      name: TICKETS_CONTAINER_NAME,
      type: ChannelType.GuildCategory,
      permissionOverwrites,
    })
    .catch((err) => {
      console.error('Failed to create tickets category:', err);
      return null;
    });
}

function parseDuration(input) {
  if (!input) return 10 * 60 * 1000;
  const text = String(input).trim().toLowerCase();

  if (/^\d+(\.\d+)?$/.test(text)) {
    return Math.round(parseFloat(text) * 60 * 1000);
  }

  let totalMs = 0;
  let matched = false;
  const regex =
    /(\d+(?:\.\d+)?)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)/g;
  let match;

  while ((match = regex.exec(text)) !== null) {
    matched = true;
    const value = parseFloat(match[1]);
    const unit = match[2];

    if (/^(s|sec|secs|second|seconds)$/.test(unit)) totalMs += value * 1000;
    else if (/^(m|min|mins|minute|minutes)$/.test(unit)) totalMs += value * 60 * 1000;
    else if (/^(h|hr|hrs|hour|hours)$/.test(unit)) totalMs += value * 60 * 60 * 1000;
    else if (/^(d|day|days)$/.test(unit)) totalMs += value * 24 * 60 * 60 * 1000;
  }

  return matched && totalMs > 0 ? Math.round(totalMs) : null;
}

function formatRemaining(endTime) {
  const diff = Math.max(0, endTime - Date.now());
  const totalSec = Math.floor(diff / 1000);
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;

  const parts = [];
  if (days) parts.push(`${days}d`);
  if (hours) parts.push(`${hours}h`);
  if (mins) parts.push(`${mins}m`);
  if (secs || parts.length === 0) parts.push(`${secs}s`);
  return parts.join(' ');
}

function buildGiveawayEmbed(g, ended = false, winners = []) {
  const emoji = g.emoji || '🎉';
  const embed = new EmbedBuilder()
    .setTitle(`${emoji} ${g.isDrop ? 'DROP: ' : ''}${g.prize}`)
    .setColor(ended ? 0x2b2d31 : 0x5865f2)
    .setFooter({
      text: ended
        ? `ID: ${g.id} • Ended at`
        : `ID: ${g.id} • ${g.winnersCount} winner(s) • Ends`,
      iconURL: client.user?.displayAvatarURL(),
    })
    .setTimestamp(ended ? Date.now() : g.endTime);

  if (!ended) {
    embed.setDescription(
      `React with ${emoji} to enter!\n` +
        `**Winners:** ${g.winnersCount}\n` +
        `**Hosted by:** <@${g.hostId}>\n` +
        `**Ends in:** <t:${Math.floor(g.endTime / 1000)}:R> (${formatRemaining(g.endTime)})`
    );
  } else {
    const winnerText =
      winners.length > 0 ? winners.map((id) => `<@${id}>`).join(', ') : 'No valid entries.';
    embed.setDescription(
      `**Winner(s):** ${winnerText}\n` +
        `**Hosted by:** <@${g.hostId}>`
    );
  }

  return embed;
}

async function fetchReactionUsers(message, emojiStr) {
  const reaction = message.reactions.cache.find((r) =>
    r.emoji.id
      ? r.emoji.toString() === emojiStr || r.emoji.id === emojiStr
      : r.emoji.name === emojiStr
  );
  if (!reaction) return [];

  const users = await reaction.users.fetch().catch(() => null);
  if (!users) return [];
  return users.filter((u) => !u.bot).map((u) => u.id);
}

function pickRandomWinners(userIds, count) {
  const pool = [...new Set(userIds)];
  const winners = [];
  while (winners.length < count && pool.length > 0) {
    const idx = Math.floor(Math.random() * pool.length);
    winners.push(pool.splice(idx, 1)[0]);
  }
  return winners;
}

async function finishGiveaway(giveawayId, isReroll = false) {
  const giveaways = loadGiveaways();
  const g = giveaways.find((item) => item.id === giveawayId);
  if (!g) return { ok: false, message: 'Giveaway not found.' };

  if (activeTimers.has(giveawayId)) {
    clearTimeout(activeTimers.get(giveawayId));
    activeTimers.delete(giveawayId);
  }

  const guild = await client.guilds.fetch(g.guildId).catch(() => null);
  const channel = guild ? await guild.channels.fetch(g.channelId).catch(() => null) : null;
  const message = channel ? await channel.messages.fetch(g.messageId).catch(() => null) : null;

  let entrants = [];
  if (message) {
    entrants = await fetchReactionUsers(message, g.emoji || '🎉');
  }

  const winners = pickRandomWinners(entrants, g.winnersCount);
  g.ended = true;
  g.winners = winners;
  saveGiveaways(giveaways);

  if (message) {
    await message
      .edit({
        content: isReroll ? '🎉 **GIVEAWAY REROLLED** 🎉' : '🎉🎉 **GIVEAWAY ENDED** 🎉🎉',
        embeds: [buildGiveawayEmbed(g, true, winners)],
      })
      .catch(() => null);

    if (channel && channel.isTextBased()) {
      if (winners.length > 0) {
        const mentions = winners.map((id) => `<@${id}>`).join(', ');
        await channel
          .send(
            `Congratulations, ${mentions}! You won ${g.emoji || '🎉'} **${g.prize}** in <#${g.channelId}>!`
          )
          .catch(() => null);
      } else {
        await channel
          .send(`No valid participants entered the giveaway for **${g.prize}** (\`${g.id}\`).`)
          .catch(() => null);
      }
    }
  }

  return { ok: true, winners };
}

function scheduleGiveaway(g) {
  if (g.ended) return;
  if (activeTimers.has(g.id)) {
    clearTimeout(activeTimers.get(g.id));
  }
  const delay = Math.min(Math.max(0, g.endTime - Date.now()), 2147483647);
  const timer = setTimeout(() => {
    const current = loadGiveaways().find((item) => item.id === g.id);
    if (!current || current.ended) return;
    if (current.endTime > Date.now()) {
      scheduleGiveaway(current);
      return;
    }
    finishGiveaway(g.id, false).catch((err) => console.error('finishGiveaway error:', err));
  }, delay);
  activeTimers.set(g.id, timer);
}

async function createGiveawayRecord({
  guild,
  channel,
  hostId,
  durationMs,
  winnersCount,
  prize,
  emoji,
  isDrop = false,
}) {
  const cleanEmoji = (emoji && emoji.trim()) || '🎉';
  const id = `gw_${Date.now().toString(36)}_${Math.floor(Math.random() * 1000)}`;
  const record = {
    id,
    guildId: guild.id,
    channelId: channel.id,
    messageId: null,
    hostId,
    prize,
    winnersCount,
    emoji: cleanEmoji,
    isDrop,
    startTime: Date.now(),
    endTime: Date.now() + durationMs,
    ended: false,
    winners: [],
  };

  const sentMsg = await channel.send({
    content: isDrop ? '💧 **DROP GIVEAWAY** 💧' : '🎉 **GIVEAWAY** 🎉',
    embeds: [buildGiveawayEmbed(record, false)],
  });

  await sentMsg.react(cleanEmoji).catch(async () => {
    record.emoji = '🎉';
    await sentMsg.edit({ embeds: [buildGiveawayEmbed(record, false)] }).catch(() => null);
    await sentMsg.react('🎉').catch(() => null);
  });

  record.messageId = sentMsg.id;
  const giveaways = loadGiveaways();
  giveaways.push(record);
  saveGiveaways(giveaways);
  scheduleGiveaway(record);

  return record;
}

const commands = [
  new SlashCommandBuilder()
    .setName('ping')
    .setDescription('Check bot latency and API ping'),

  new SlashCommandBuilder()
    .setName('msgasbot')
    .setDescription('Open a modal to send a message directly as the bot')
    .addChannelOption((opt) =>
      opt
        .setName('channel')
        .setDescription('Target channel (defaults to current channel)')
        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
        .setRequired(false)
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages),

  new SlashCommandBuilder()
    .setName('streak')
    .setDescription('View streak and level (1-100) for yourself or a member')
    .addUserOption((opt) =>
      opt.setName('user').setDescription('Target member').setRequired(false)
    ),

  new SlashCommandBuilder()
    .setName('clear')
    .setDescription('Clear messages in this channel')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
    .addSubcommand((sub) =>
      sub
        .setName('msgs')
        .setDescription('Delete a specified number of messages (1-100)')
        .addIntegerOption((opt) =>
          opt
            .setName('amount')
            .setDescription('Number of messages to delete (1 to 100)')
            .setMinValue(1)
            .setMaxValue(100)
            .setRequired(true)
        )
    ),

  new SlashCommandBuilder()
    .setName('kick')
    .setDescription('Kick a member from the server')
    .addUserOption((option) =>
      option.setName('user').setDescription('The member to kick').setRequired(true)
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.KickMembers),

  new SlashCommandBuilder()
    .setName('ban')
    .setDescription('Ban a member from the server')
    .addUserOption((option) =>
      option.setName('user').setDescription('The member to ban').setRequired(true)
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.BanMembers),

  new SlashCommandBuilder()
    .setName('timeout')
    .setDescription('Timeout a member using any duration format (e.g. 10m, 2h, 1d)')
    .addUserOption((option) =>
      option.setName('user').setDescription('The member to timeout').setRequired(true)
    )
    .addStringOption((option) =>
      option
        .setName('duration')
        .setDescription('Duration (e.g. 10m, 2h, 1d, 30 minutes) - Default: 10m')
        .setRequired(false)
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers),

  new SlashCommandBuilder()
    .setName('warn')
    .setDescription('تحذير عضو في السيرفر')
    .addUserOption((option) =>
      option.setName('user').setDescription('العضو المراد تحذيره').setRequired(true)
    )
    .addStringOption((option) =>
      option.setName('reason').setDescription('سبب التحذير').setRequired(false)
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers),

  new SlashCommandBuilder()
    .setName('hype')
    .setDescription('إعطاء هايب لعضو ورفع لفله بمقدار 1')
    .addUserOption((option) =>
      option.setName('user').setDescription('العضو المميز').setRequired(true)
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

  new SlashCommandBuilder()
    .setName('addrole')
    .setDescription('إعطاء رول معينة لعضو')
    .addUserOption((option) =>
      option.setName('user').setDescription('العضو').setRequired(true)
    )
    .addRoleOption((option) =>
      option.setName('role').setDescription('الرول المطلوب إعطاؤها').setRequired(true)
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageRoles),

  new SlashCommandBuilder()
    .setName('gcreate')
    .setDescription('Start an interactive setup to create a giveaway')
    .addChannelOption((opt) =>
      opt.setName('channel').setDescription('Channel for the giveaway').setRequired(false)
    ),

  new SlashCommandBuilder()
    .setName('gstart')
    .setDescription('Quickly launch a giveaway (e.g. 10m, 2h, 1d)')
    .addStringOption((opt) =>
      opt.setName('time').setDescription('Duration (e.g. 30s, 10m, 2h, 1d)').setRequired(true)
    )
    .addIntegerOption((opt) =>
      opt.setName('winners').setDescription('Number of winners').setMinValue(1).setRequired(true)
    )
    .addStringOption((opt) =>
      opt.setName('prize').setDescription('Prize description').setRequired(true)
    )
    .addChannelOption((opt) =>
      opt.setName('channel').setDescription('Target channel').setRequired(false)
    )
    .addStringOption((opt) =>
      opt.setName('emoji').setDescription('Reaction emoji (default: 🎉)').setRequired(false)
    ),

  new SlashCommandBuilder()
    .setName('gdrop')
    .setDescription('Launch an instant drop giveaway')
    .addStringOption((opt) =>
      opt.setName('time').setDescription('Duration (e.g. 30s, 5m, 1h)').setRequired(true)
    )
    .addIntegerOption((opt) =>
      opt.setName('winners').setDescription('Number of winners').setMinValue(1).setRequired(true)
    )
    .addStringOption((opt) =>
      opt.setName('prize').setDescription('Drop prize').setRequired(true)
    )
    .addChannelOption((opt) =>
      opt.setName('channel').setDescription('Target channel').setRequired(false)
    )
    .addStringOption((opt) =>
      opt.setName('emoji').setDescription('Reaction emoji (default: 🎉)').setRequired(false)
    ),

  new SlashCommandBuilder()
    .setName('gend')
    .setDescription('End an active giveaway early and pick winners')
    .addStringOption((opt) =>
      opt.setName('giveaway_id').setDescription('Giveaway ID').setRequired(true)
    ),

  new SlashCommandBuilder()
    .setName('greroll')
    .setDescription('Pick new winner(s) for an ended giveaway')
    .addStringOption((opt) =>
      opt.setName('giveaway_id').setDescription('Giveaway ID').setRequired(true)
    ),

  new SlashCommandBuilder()
    .setName('gdelete')
    .setDescription('Cancel and delete a giveaway without picking winners')
    .addStringOption((opt) =>
      opt.setName('giveaway_id').setDescription('Giveaway ID').setRequired(true)
    ),

  new SlashCommandBuilder()
    .setName('glist')
    .setDescription('Show all currently running giveaways in this server'),

  new SlashCommandBuilder()
    .setName('giveaway')
    .setDescription('Edit an existing giveaway')
    .addSubcommand((sub) =>
      sub
        .setName('edit')
        .setDescription('Edit winner count, prize, or add time to a giveaway')
        .addStringOption((opt) =>
          opt.setName('giveaway_id').setDescription('Giveaway ID').setRequired(true)
        )
        .addIntegerOption((opt) =>
          opt
            .setName('winners')
            .setDescription('New winner count')
            .setMinValue(1)
            .setRequired(false)
        )
        .addStringOption((opt) =>
          opt.setName('prize').setDescription('New prize').setRequired(false)
        )
        .addStringOption((opt) =>
          opt
            .setName('add_time')
            .setDescription('Extra time to add (e.g. 10m, 1h)')
            .setRequired(false)
        )
    ),
].map((cmd) => cmd.toJSON());

client.once('clientReady', async () => {
  console.log(`Bot is online as: ${client.user.tag}`);
  ensureStreakFileExists();

  const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_TOKEN);
  try {
    await rest.put(Routes.applicationCommands(client.user.id), { body: commands });
    console.log('Slash commands registered successfully!');
  } catch (err) {
    console.error('Slash command registration error:', err);
  }

  await ensureTicketPanels();

  for (const [, guild] of client.guilds.cache) {
    await seedAllGuildMembers(guild);
    setTimeout(() => {
      updateStreakChannelBoard(guild).catch((err) =>
        console.error('Initial streak board sync error:', err)
      );
    }, 2000);
  }

  const giveaways = loadGiveaways();
  for (const g of giveaways) {
    if (!g.ended) {
      if (g.endTime <= Date.now()) {
        await finishGiveaway(g.id, false).catch(() => null);
      } else {
        scheduleGiveaway(g);
      }
    }
  }
});

client.on('guildMemberAdd', async (member) => {
  if (!member.guild || member.user?.bot) return;
  const data = loadStreakData();
  if (!data.guilds[member.guild.id]) {
    data.guilds[member.guild.id] = { boardMessageId: null, users: {} };
  }
  ensureMemberStreakRecord(data.guilds[member.guild.id], member.id, member.user.username);
  saveStreakData(data);
  scheduleStreakBoardUpdate(member.guild);
});

client.on('messageReactionAdd', async (reaction, user) => {
  if (user.bot || !reaction.message.guild) return;
  const cooldownKey = `rx:${reaction.message.guild.id}:${user.id}`;
  const last = xpCooldowns.get(cooldownKey) || 0;
  if (Date.now() - last < XP_COOLDOWN_MS) return;
  xpCooldowns.set(cooldownKey, Date.now());

  await recordMemberActivity(reaction.message.guild, user, {
    xpGain: 5,
    countMessage: false,
  });
});

client.on('messageCreate', async (message) => {
  if (message.author.bot || !message.guild) return;

  // رد ذكي عبر Gemini عند منشن البوت
  const isMentioned =
    message.mentions.has(client.user.id) ||
    new RegExp(`^<@!?${client.user.id}>`).test(message.content.trim());

  if (isMentioned) {
    const cleanText = message.content
      .replace(new RegExp(`<@!?${client.user.id}>`, 'g'), '')
      .trim();

    if (!cleanText) {
      await message.reply(
        `نعم يا مولاي السلطان <@${message.author.id}>؟ اكتب سؤالك أو كلامك بعد المنشن.`
      );
      return;
    }

    await message.channel.sendTyping().catch(() => null);
    const aiReply = await askAI(cleanText);
    await message.reply(aiReply).catch((err) => console.error('AI reply error:', err));
    return;
  }

  if (message.channel.name === 'لا-ترسل') {
    await message.delete().catch((err) => {
      console.error('Message delete error:', err);
    });

    const member =
      message.member ||
      (await message.guild.members.fetch(message.author.id).catch(() => null));

    if (!member) return;

    if (!member.bannable) {
      await message.channel
        .send(
          `Deleted message from **${message.author.tag}**, but cannot ban due to role hierarchy or permissions.`
        )
        .catch(() => null);
      return;
    }

    try {
      await member.ban({ reason: 'Sent a message in #لا-ترسل' });
    } catch (err) {
      console.error('Auto-ban error:', err);
    }
    return;
  }

  const cooldownKey = `msg:${message.guild.id}:${message.author.id}`;
  const last = xpCooldowns.get(cooldownKey) || 0;
  if (Date.now() - last >= XP_COOLDOWN_MS) {
    xpCooldowns.set(cooldownKey, Date.now());
    const result = await recordMemberActivity(message.guild, message.author, {
      xpGain: 15,
      countMessage: true,
    });
    if (result && result.leveledUp) {
      await message.channel
        .send(
          `🎉 مبروك <@${message.author.id}>! وصلت إلى **اللفل ${result.newLevel}**!`
        )
        .catch(() => null);
    }
  }
});

client.on('interactionCreate', async (interaction) => {
  if (!interaction.guild) return;
  const guild = interaction.guild;

  // ================= Buttons =================
  if (interaction.isButton()) {
    if (interaction.customId === 'ticket_open') {
      const ticketsData = loadTicketsData();
      if (!ticketsData.openTickets[guild.id]) {
        ticketsData.openTickets[guild.id] = {};
      }

      const existingChannelId = ticketsData.openTickets[guild.id][interaction.user.id];
      if (existingChannelId) {
        const existingCh = guild.channels.cache.get(existingChannelId);
        if (existingCh) {
          return safeReply(interaction, {
            content: `لديك تيكت مفتوح بالفعل في <#${existingCh.id}>`,
            ephemeral: true,
          });
        }
        delete ticketsData.openTickets[guild.id][interaction.user.id];
      }

      const staffRole = guild.roles.cache.find(
        (r) => r.name.trim().toLowerCase() === STAFF_ROLE_NAME
      );

      const overwrites = [
        {
          id: guild.roles.everyone.id,
          deny: [PermissionFlagsBits.ViewChannel],
        },
        {
          id: interaction.user.id,
          allow: [
            PermissionFlagsBits.ViewChannel,
            PermissionFlagsBits.SendMessages,
            PermissionFlagsBits.ReadMessageHistory,
            PermissionFlagsBits.AttachFiles,
          ],
        },
        {
          id: client.user.id,
          allow: [
            PermissionFlagsBits.ViewChannel,
            PermissionFlagsBits.SendMessages,
            PermissionFlagsBits.ManageChannels,
            PermissionFlagsBits.ReadMessageHistory,
          ],
        },
      ];

      if (staffRole) {
        overwrites.push({
          id: staffRole.id,
          allow: [
            PermissionFlagsBits.ViewChannel,
            PermissionFlagsBits.SendMessages,
            PermissionFlagsBits.ReadMessageHistory,
          ],
        });
      }

      const category = await getOrCreateTicketsCategory(guild, overwrites);
      const safeName =
        interaction.user.username
          .toLowerCase()
          .replace(/[^a-z0-9-_]/g, '')
          .slice(0, 20) || 'user';

      const ticketChannel = await guild.channels
        .create({
          name: `ticket-${safeName}`,
          type: ChannelType.GuildText,
          parent: category?.id || null,
          permissionOverwrites: overwrites,
        })
        .catch((err) => {
          console.error('Create ticket channel error:', err);
          return null;
        });

      if (!ticketChannel) {
        return safeReply(interaction, {
          content: 'تعذر إنشاء قناة التيكت. تحقق من صلاحيات البوت.',
          ephemeral: true,
        });
      }

      ticketsData.openTickets[guild.id][interaction.user.id] = ticketChannel.id;
      saveTicketsData(ticketsData);

      const closeRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId('ticket_close')
          .setLabel('Close Ticket')
          .setEmoji('🔒')
          .setStyle(ButtonStyle.Danger)
      );

      await ticketChannel.send({
        content: `<@${interaction.user.id}> ${staffRole ? `<@&${staffRole.id}>` : ''}`,
        embeds: [
          new EmbedBuilder()
            .setTitle('🎫 تيكت جديد')
            .setColor(0x5865f2)
            .setDescription('أهلاً بك! اشرح طلبك أو مشكلتك هنا وسيتم الرد عليك في أقرب وقت.'),
        ],
        components: [closeRow],
      });

      return safeReply(interaction, {
        content: `✅ تم فتح التيكت الخاص بك: <#${ticketChannel.id}>`,
        ephemeral: true,
      });
    }

    if (interaction.customId === 'ticket_close') {
      const member =
        interaction.member ||
        (await guild.members.fetch(interaction.user.id).catch(() => null));
      const ticketsData = loadTicketsData();
      const guildTickets = ticketsData.openTickets[guild.id] || {};
      const ownerId = Object.keys(guildTickets).find(
        (uid) => guildTickets[uid] === interaction.channel.id
      );

      const isOwner = ownerId && ownerId === interaction.user.id;
      if (!isOwner && !canCloseTicket(member, guild)) {
        return safeReply(interaction, {
          content: 'لا تملك صلاحية إغلاق هذا التيكت.',
          ephemeral: true,
        });
      }

      if (ownerId) {
        delete guildTickets[ownerId];
        saveTicketsData(ticketsData);
      }

      await safeReply(interaction, { content: '🔒 جاري إغلاق التيكت...' });
      setTimeout(() => {
        interaction.channel.delete('Ticket closed').catch(() => null);
      }, 1500);
      return;
    }

    if (interaction.customId === 'gcreate_open_modal') {
      const setup = pendingGiveawaySetups.get(interaction.user.id);
      if (!setup) {
        return safeReply(interaction, {
          content: 'انتهت جلسة الإعداد، أعد استخدام `/gcreate`.',
          ephemeral: true,
        });
      }

      const modal = new ModalBuilder()
        .setCustomId('gcreate_modal')
        .setTitle('إعداد الجيف أواي');

      const timeInput = new TextInputBuilder()
        .setCustomId('gw_time')
        .setLabel('المدة (مثال: 10m, 2h, 1d)')
        .setStyle(TextInputStyle.Short)
        .setRequired(true);

      const winnersInput = new TextInputBuilder()
        .setCustomId('gw_winners')
        .setLabel('عدد الفائزين')
        .setStyle(TextInputStyle.Short)
        .setRequired(true);

      const prizeInput = new TextInputBuilder()
        .setCustomId('gw_prize')
        .setLabel('الجائزة')
        .setStyle(TextInputStyle.Short)
        .setRequired(true);

      const emojiInput = new TextInputBuilder()
        .setCustomId('gw_emoji')
        .setLabel('إيموجي التفاعل (اختياري - الافتراضي 🎉)')
        .setStyle(TextInputStyle.Short)
        .setRequired(false);

      modal.addComponents(
        new ActionRowBuilder().addComponents(timeInput),
        new ActionRowBuilder().addComponents(winnersInput),
        new ActionRowBuilder().addComponents(prizeInput),
        new ActionRowBuilder().addComponents(emojiInput)
      );

      return interaction.showModal(modal);
    }
  }

  // ================= Modals =================
  if (interaction.isModalSubmit()) {
    if (interaction.customId === 'msgasbot_modal') {
      const text = interaction.fields.getTextInputValue('msg_text');
      const targetChannelId =
        msgAsBotChannels.get(interaction.user.id) || interaction.channel.id;
      msgAsBotChannels.delete(interaction.user.id);

      const targetChannel =
        guild.channels.cache.get(targetChannelId) || interaction.channel;

      if (!targetChannel || !targetChannel.isTextBased()) {
        return safeReply(interaction, { content: 'القناة غير صالحة.', ephemeral: true });
      }

      await targetChannel.send({ content: text });
      return safeReply(interaction, {
        content: `✅ تم إرسال الرسالة في <#${targetChannel.id}>`,
        ephemeral: true,
      });
    }

    if (interaction.customId === 'gcreate_modal') {
      const setup = pendingGiveawaySetups.get(interaction.user.id);
      pendingGiveawaySetups.delete(interaction.user.id);

      const durationMs = parseDuration(interaction.fields.getTextInputValue('gw_time'));
      const winnersCount = parseInt(interaction.fields.getTextInputValue('gw_winners'), 10);
      const prize = interaction.fields.getTextInputValue('gw_prize').trim();
      const emoji = interaction.fields.getTextInputValue('gw_emoji')?.trim() || '🎉';
      const targetChannel =
        (setup?.channelId && guild.channels.cache.get(setup.channelId)) ||
        interaction.channel;

      if (!durationMs || Number.isNaN(winnersCount) || winnersCount < 1 || !prize) {
        return safeReply(interaction, {
          content: 'بيانات غير صحيحة. تأكد من المدة وعدد الفائزين والجائزة.',
          ephemeral: true,
        });
      }

      const record = await createGiveawayRecord({
        guild,
        channel: targetChannel,
        hostId: interaction.user.id,
        durationMs,
        winnersCount,
        prize,
        emoji,
        isDrop: false,
      });

      return safeReply(interaction, {
        content: `✅ تم إنشاء الجيف أواي (\`${record.id}\`) في <#${targetChannel.id}>!`,
        ephemeral: true,
      });
    }
  }

  // ================= Slash Commands =================
  if (!interaction.isChatInputCommand()) return;
  const { commandName } = interaction;

  if (commandName === 'ping') {
    const apiPing = Math.round(client.ws.ping);
    return safeReply(interaction, `🏓 Pong! API Latency: **${apiPing}ms**`);
  }

  if (commandName === 'msgasbot') {
    const channel = interaction.options.getChannel('channel') || interaction.channel;
    msgAsBotChannels.set(interaction.user.id, channel.id);

    const modal = new ModalBuilder()
      .setCustomId('msgasbot_modal')
      .setTitle('إرسال رسالة باسم البوت');

    const input = new TextInputBuilder()
      .setCustomId('msg_text')
      .setLabel('نص الرسالة')
      .setStyle(TextInputStyle.Paragraph)
      .setRequired(true);

    modal.addComponents(new ActionRowBuilder().addComponents(input));
    return interaction.showModal(modal);
  }

  if (commandName === 'streak') {
    const target = interaction.options.getUser('user') || interaction.user;
    if (target.bot) {
      return safeReply(interaction, { content: 'البوتات لا تملك ستريك أو لفلات.', ephemeral: true });
    }

    const data = loadStreakData();
    if (!data.guilds[guild.id]) {
      data.guilds[guild.id] = { boardMessageId: null, users: {} };
    }
    const record = ensureMemberStreakRecord(
      data.guilds[guild.id],
      target.id,
      target.username
    );
    saveStreakData(data);

    const level = calculateLevelFromXp(record.xp || 0);
    const nextLvl = Math.min(MAX_LEVEL, level + 1);
    const nextXp = totalXpForLevel(nextLvl);

    const embed = new EmbedBuilder()
      .setTitle(`📊 إحصائيات ${target.username}`)
      .setColor(0xff6b00)
      .addFields(
        { name: '🔥 الستريك الحالي', value: `${record.streak || 0} يوم`, inline: true },
        { name: '🏆 أعلى ستريك', value: `${record.bestStreak || 0} يوم`, inline: true },
        { name: '⬆️ اللفل', value: `${level} / ${MAX_LEVEL}`, inline: true },
        {
          name: '✨ الخبرة (XP)',
          value: level >= MAX_LEVEL ? `${record.xp || 0} (MAX)` : `${record.xp || 0} / ${nextXp}`,
          inline: true,
        },
        { name: '💬 الرسائل', value: `${record.messages || 0}`, inline: true }
      )
      .setThumbnail(target.displayAvatarURL());

    return safeReply(interaction, { embeds: [embed] });
  }

  if (commandName === 'clear') {
    const sub = interaction.options.getSubcommand();
    if (sub === 'msgs') {
      const amount = interaction.options.getInteger('amount');
      const deleted = await interaction.channel.bulkDelete(amount, true).catch(() => null);
      return safeReply(interaction, {
        content: `🧹 تم حذف **${deleted ? deleted.size : 0}** رسالة.`,
        ephemeral: true,
      });
    }
  }

  if (commandName === 'kick') {
    const targetUser = interaction.options.getUser('user');
    const member = await guild.members.fetch(targetUser.id).catch(() => null);
    if (!member) {
      return safeReply(interaction, { content: 'العضو غير موجود في السيرفر.', ephemeral: true });
    }
    if (!member.kickable) {
      return safeReply(interaction, { content: 'لا أملك صلاحية طرد هذا العضو.', ephemeral: true });
    }
    await member.kick(`Kicked by ${interaction.user.tag}`);
    return safeReply(interaction, `👢 تم طرد <@${targetUser.id}> من السيرفر.`);
  }

  if (commandName === 'ban') {
    const targetUser = interaction.options.getUser('user');
    const member = await guild.members.fetch(targetUser.id).catch(() => null);
    if (member && !member.bannable) {
      return safeReply(interaction, { content: 'لا أملك صلاحية حظر هذا العضو.', ephemeral: true });
    }
    await guild.members.ban(targetUser.id, { reason: `Banned by ${interaction.user.tag}` });
    return safeReply(interaction, `🔨 تم حظر <@${targetUser.id}> من السيرفر.`);
  }

  if (commandName === 'timeout') {
    const targetUser = interaction.options.getUser('user');
    const durationInput = interaction.options.getString('duration') || '10m';
    const ms = parseDuration(durationInput);

    if (!ms || ms > 28 * DAY_MS) {
      return safeReply(interaction, {
        content: 'مدة غير صالحة (الحد الأقصى 28 يوماً، مثال: 10m, 2h, 1d).',
        ephemeral: true,
      });
    }

    const member = await guild.members.fetch(targetUser.id).catch(() => null);
    if (!member || !member.moderatable) {
      return safeReply(interaction, {
        content: 'لا أملك صلاحية إعطاء تايم أوت لهذا العضو.',
        ephemeral: true,
      });
    }

    await member.timeout(ms, `Timed out by ${interaction.user.tag}`);
    return safeReply(interaction, `⏳ تم إعطاء <@${targetUser.id}> تايم أوت لمدة **${durationInput}**.`);
  }

  if (commandName === 'warn') {
    const targetUser = interaction.options.getUser('user');
    const reason = interaction.options.getString('reason') || 'لم يتم تحديد سبب';

    if (targetUser.bot) {
      return safeReply(interaction, { content: 'لا يمكنك تحذير البوتات!', ephemeral: true });
    }

    const warningsData = loadWarnings();
    if (!warningsData.guilds[guild.id]) {
      warningsData.guilds[guild.id] = {};
    }
    if (!warningsData.guilds[guild.id][targetUser.id]) {
      warningsData.guilds[guild.id][targetUser.id] = [];
    }

    const newWarn = {
      id: Date.now().toString(36),
      moderatorId: interaction.user.id,
      reason,
      timestamp: Date.now(),
    };

    warningsData.guilds[guild.id][targetUser.id].push(newWarn);
    saveWarnings(warningsData);

    const totalWarns = warningsData.guilds[guild.id][targetUser.id].length;

    const warnEmbed = new EmbedBuilder()
      .setTitle('⚠️ تحذير عضو')
      .setColor(0xffcc00)
      .addFields(
        { name: 'العضو', value: `<@${targetUser.id}>`, inline: true },
        { name: 'المشرف', value: `<@${interaction.user.id}>`, inline: true },
        { name: 'عدد التحذيرات', value: `${totalWarns}`, inline: true },
        { name: 'السبب', value: reason }
      )
      .setTimestamp();

    await targetUser
      .send(
        `⚠️ لقد تم تحذيرك في سيرفر **${guild.name}**.\n**السبب:** ${reason}\n**إجمالي تحذيراتك:** ${totalWarns}`
      )
      .catch(() => null);

    return safeReply(interaction, { embeds: [warnEmbed] });
  }

  if (commandName === 'hype') {
    const targetUser = interaction.options.getUser('user');

    if (targetUser.bot) {
      return safeReply(interaction, { content: 'لا يمكنك إعطاء هايب للبوتات!', ephemeral: true });
    }

    const data = loadStreakData();
    if (!data.guilds[guild.id]) {
      data.guilds[guild.id] = { boardMessageId: null, users: {} };
    }
    const guildStore = data.guilds[guild.id];
    const record = ensureMemberStreakRecord(guildStore, targetUser.id, targetUser.username);

    const currentLevel = calculateLevelFromXp(record.xp || 0);
    if (currentLevel >= MAX_LEVEL) {
      return safeReply(interaction, {
        content: `<@${targetUser.id}> وصل بالفعل للحد الأقصى (لفل **${MAX_LEVEL}**)!`,
        ephemeral: true,
      });
    }

    const newLevel = currentLevel + 1;
    record.xp = totalXpForLevel(newLevel);
    record.level = newLevel;

    saveStreakData(data);
    scheduleStreakBoardUpdate(guild);

    const hypeEmbed = new EmbedBuilder()
      .setTitle('🔥 HYPE FROM ALAA!')
      .setColor(0xff00aa)
      .setDescription(
        `🎉 يا سلام! <@${targetUser.id}> حصل على **HYPE** من **علاء** لأنه عضو مميز جداً!\n\n` +
          `⬆️ ارتفع لفله بمقدار **+1** (من **${currentLevel}** إلى **${newLevel}**)!`
      )
      .setTimestamp();

    return safeReply(interaction, {
      content: `<@${targetUser.id}>`,
      embeds: [hypeEmbed],
    });
  }

  if (commandName === 'addrole') {
    const targetUser = interaction.options.getUser('user');
    const role = interaction.options.getRole('role');

    const member = await guild.members.fetch(targetUser.id).catch(() => null);
    if (!member) {
      return safeReply(interaction, {
        content: 'لم أتمكن من العثور على هذا العضو في السيرفر.',
        ephemeral: true,
      });
    }

    const botMember = guild.members.me;
    if (!botMember.permissions.has(PermissionFlagsBits.ManageRoles)) {
      return safeReply(interaction, {
        content: 'لا أملك صلاحية Manage Roles لإعطاء الرولات.',
        ephemeral: true,
      });
    }

    if (role.position >= botMember.roles.highest.position) {
      return safeReply(interaction, {
        content:
          'لا يمكنني إعطاء هذه الرول لأنها أعلى من رول البوت أو تساويها! ارفع رول البوت فوقها.',
        ephemeral: true,
      });
    }

    if (member.roles.cache.has(role.id)) {
      return safeReply(interaction, {
        content: `<@${targetUser.id}> يمتلك رول ${role} بالفعل!`,
        ephemeral: true,
      });
    }

    try {
      await member.roles.add(role, `Added by ${interaction.user.tag} via /addrole`);
      return safeReply(interaction, {
        content: `✅ تم إعطاء <@${targetUser.id}> رول ${role} بنجاح!`,
      });
    } catch (err) {
      console.error('addrole error:', err);
      return safeReply(interaction, {
        content: 'حدث خطأ أثناء محاولة إعطاء الرول. تأكد من الصلاحيات وترتيب الرولات.',
        ephemeral: true,
      });
    }
  }

  if (commandName === 'gcreate') {
    if (!canManageGiveaway(interaction)) {
      return safeReply(interaction, {
        content: 'لا تملك صلاحية إنشاء جيف أواي.',
        ephemeral: true,
      });
    }
    const channel = interaction.options.getChannel('channel') || interaction.channel;
    pendingGiveawaySetups.set(interaction.user.id, { channelId: channel.id });

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId('gcreate_open_modal')
        .setLabel('فتح نموذج الجيف أواي')
        .setStyle(ButtonStyle.Success)
    );

    return safeReply(interaction, {
      content: `اضغط الزر لفتح نموذج إنشاء الجيف أواي في <#${channel.id}>:`,
      components: [row],
      ephemeral: true,
    });
  }

  if (commandName === 'gstart' || commandName === 'gdrop') {
    if (!canManageGiveaway(interaction)) {
      return safeReply(interaction, {
        content: 'لا تملك صلاحية إطلاق جيف أواي.',
        ephemeral: true,
      });
    }

    const durationMs = parseDuration(interaction.options.getString('time'));
    const winnersCount = interaction.options.getInteger('winners');
    const prize = interaction.options.getString('prize');
    const channel = interaction.options.getChannel('channel') || interaction.channel;
    const emoji = interaction.options.getString('emoji') || '🎉';

    if (!durationMs) {
      return safeReply(interaction, {
        content: 'صيغة المدة غير صحيحة (مثال: 30s, 10m, 2h, 1d).',
        ephemeral: true,
      });
    }

    const record = await createGiveawayRecord({
      guild,
      channel,
      hostId: interaction.user.id,
      durationMs,
      winnersCount,
      prize,
      emoji,
      isDrop: commandName === 'gdrop',
    });

    return safeReply(interaction, {
      content: `✅ تم إطلاق الجيف أواي (\`${record.id}\`) في <#${channel.id}>!`,
      ephemeral: true,
    });
  }

  if (commandName === 'gend') {
    if (!canManageGiveaway(interaction)) {
      return safeReply(interaction, { content: 'لا تملك صلاحية إنهاء الجيف أواي.', ephemeral: true });
    }
    const id = interaction.options.getString('giveaway_id');
    const res = await finishGiveaway(id, false);
    return safeReply(interaction, {
      content: res.ok ? `✅ تم إنهاء الجيف أواي \`${id}\`.` : `❌ ${res.message}`,
      ephemeral: true,
    });
  }

  if (commandName === 'greroll') {
    if (!canManageGiveaway(interaction)) {
      return safeReply(interaction, { content: 'لا تملك صلاحية إعادة السحب.', ephemeral: true });
    }
    const id = interaction.options.getString('giveaway_id');
    const res = await finishGiveaway(id, true);
    return safeReply(interaction, {
      content: res.ok ? `🔁 تم إعادة سحب الفائزين للجيف أواي \`${id}\`.` : `❌ ${res.message}`,
      ephemeral: true,
    });
  }

  if (commandName === 'gdelete') {
    if (!canManageGiveaway(interaction)) {
      return safeReply(interaction, { content: 'لا تملك صلاحية حذف الجيف أواي.', ephemeral: true });
    }
    const id = interaction.options.getString('giveaway_id');
    const giveaways = loadGiveaways();
    const idx = giveaways.findIndex((g) => g.id === id && g.guildId === guild.id);
    if (idx === -1) {
      return safeReply(interaction, { content: 'لم يتم العثور على الجيف أواي.', ephemeral: true });
    }

    if (activeTimers.has(id)) {
      clearTimeout(activeTimers.get(id));
      activeTimers.delete(id);
    }

    const removed = giveaways.splice(idx, 1)[0];
    saveGiveaways(giveaways);

    const ch = await guild.channels.fetch(removed.channelId).catch(() => null);
    const msg = ch && removed.messageId ? await ch.messages.fetch(removed.messageId).catch(() => null) : null;
    if (msg) await msg.delete().catch(() => null);

    return safeReply(interaction, { content: `🗑️ تم حذف الجيف أواي \`${id}\`.`, ephemeral: true });
  }

  if (commandName === 'glist') {
    const active = loadGiveaways().filter((g) => g.guildId === guild.id && !g.ended);
    if (active.length === 0) {
      return safeReply(interaction, { content: 'لا توجد جيف أواي نشطة حالياً.', ephemeral: true });
    }
    const lines = active.map(
      (g) => `• \`${g.id}\` — **${g.prize}** في <#${g.channelId}> (ينتهي <t:${Math.floor(g.endTime / 1000)}:R>)`
    );
    return safeReply(interaction, { content: lines.join('\n'), ephemeral: true });
  }

  if (commandName === 'giveaway') {
    if (!canManageGiveaway(interaction)) {
      return safeReply(interaction, { content: 'لا تملك صلاحية تعديل الجيف أواي.', ephemeral: true });
    }
    const sub = interaction.options.getSubcommand();
    if (sub === 'edit') {
      const id = interaction.options.getString('giveaway_id');
      const newWinners = interaction.options.getInteger('winners');
      const newPrize = interaction.options.getString('prize');
      const addTimeStr = interaction.options.getString('add_time');

      const giveaways = loadGiveaways();
      const g = giveaways.find((item) => item.id === id && item.guildId === guild.id);
      if (!g) {
        return safeReply(interaction, { content: 'لم يتم العثور على الجيف أواي.', ephemeral: true });
      }

      if (newWinners) g.winnersCount = newWinners;
      if (newPrize) g.prize = newPrize;
      if (addTimeStr) {
        const extraMs = parseDuration(addTimeStr);
        if (!extraMs) {
          return safeReply(interaction, { content: 'صيغة الوقت الإضافي غير صحيحة.', ephemeral: true });
        }
        g.endTime = Math.max(Date.now(), g.endTime) + extraMs;
        if (!g.ended) scheduleGiveaway(g);
      }

      saveGiveaways(giveaways);

      const ch = await guild.channels.fetch(g.channelId).catch(() => null);
      const msg = ch && g.messageId ? await ch.messages.fetch(g.messageId).catch(() => null) : null;
      if (msg && !g.ended) {
        await msg.edit({ embeds: [buildGiveawayEmbed(g, false)] }).catch(() => null);
      }

      return safeReply(interaction, { content: `✅ تم تحديث الجيف أواي \`${id}\`.`, ephemeral: true });
    }
  }
});

client.login(process.env.DISCORD_TOKEN);
