require('dotenv').config();
const fs = require('fs');
const path = require('path');
const http = require('http');
const { GoogleGenAI } = require('@google/genai');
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

// يقرأ GEMINI_API_KEY من .env تلقائياً (أو يأخذ القيمة الممررة كاحتياط)
const geminiApiKey =
  process.env.GEMINI_API_KEY ||
  'AQ.Ab8RN6K5n1JOYg3sElirV3F55Evd5NTivF0foaoPgpnU9TgTGA';
const ai = new GoogleGenAI({ apiKey: geminiApiKey });

const DATA_DIR = process.env.DATA_DIR || (fs.existsSync('/data') ? '/data' : __dirname);
const GIVEAWAYS_FILE = path.join(DATA_DIR, 'giveaways.json');
const TICKETS_FILE = path.join(DATA_DIR, 'tickets.json');
const STREAK_FILE = path.join(DATA_DIR, 'streak.json');
const WARNINGS_FILE = path.join(DATA_DIR, 'warnings.json');

const TICKET_PANEL_CHANNEL_NAME = '🎫・𝐓𝐢𝐜𝐤𝐞𝐭・🎫';
const TICKETS_CONTAINER_NAME = '╭・🎫・『 𝐓𝐈𝐂𝐊𝐄𝐓𝐒 』';
const STREAK_CHANNEL_NAME = '🔥・الستريك・🔥';
const MEMBER_CHANNEL_NAME = '👤 𝐌𝐞𝐦𝐛𝐞𝐫';
const WELCOME_CHANNEL_NAME = '👋・الـتـرحـيـب・👋';
const WELCOME_GIF_URL = 'https://klipy.com/gifs/welcome-welcome-images-1';
const EVENT_ROLE_NAME = '🎉 Event Creators';
const STAFF_ROLE_NAME = '🔰 Staff';

const GREETING_BLOCKED_CHANNEL_NAMES = new Set([
  '😍・فعاليات・😍',
  '📢・الاخبار・📢',
  '💻・الأوامـر・💻',
]);

const MAX_LEVEL = 100;
const DAY_MS = 24 * 60 * 60 * 1000;
const STREAK_GRACE_MS = 48 * 60 * 60 * 1000;
const XP_COOLDOWN_MS = 15 * 1000;
const AI_COOLDOWN_MS = 6 * 1000;

const activeTimers = new Map();
const xpCooldowns = new Map();
const aiCooldowns = new Map();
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

async function safeEditReply(interaction, options) {
  try {
    const payload = typeof options === 'string' ? { content: options } : { ...options };
    return await interaction.editReply(payload);
  } catch (err) {
    if (err?.code === 10062 || err?.code === 10008) return null;
    console.error('safeEditReply error:', err);
    return null;
  }
}

function normalizeRoleName(name) {
  return String(name || '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

async function findRoleByName(guild, targetName) {
  if (!guild) return null;
  const normalizedTarget = normalizeRoleName(targetName);

  const cached = guild.roles.cache.find(
    (r) => normalizeRoleName(r.name) === normalizedTarget
  );
  if (cached) return cached;

  const roles = await guild.roles.fetch().catch(() => null);
  return (
    roles?.find((r) => normalizeRoleName(r.name) === normalizedTarget) || null
  );
}

async function hasEventCreatorRole(interaction) {
  if (!interaction.member || !interaction.guild) return false;
  if (interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) return true;

  const eventRole = await findRoleByName(interaction.guild, EVENT_ROLE_NAME);
  if (!eventRole) return false;

  if (Array.isArray(interaction.member.roles)) {
    return interaction.member.roles.includes(eventRole.id);
  }

  const member =
    interaction.member.roles?.cache
      ? interaction.member
      : await interaction.guild.members.fetch(interaction.user.id).catch(() => null);

  return Boolean(member?.roles?.cache?.has(eventRole.id));
}

async function canManageGiveaway(interaction) {
  return hasEventCreatorRole(interaction);
}

async function findStaffRole(guild) {
  return findRoleByName(guild, STAFF_ROLE_NAME);
}

async function isStaffMember(member, guild) {
  if (!member || !guild) return false;
  if (member.permissions?.has(PermissionFlagsBits.Administrator)) return true;

  const staffRole = await findStaffRole(guild);
  if (!staffRole) {
    return member.permissions?.has(PermissionFlagsBits.ManageChannels) || false;
  }

  return (
    member.roles?.cache?.has(staffRole.id) ||
    (member.roles?.highest?.comparePositionTo(staffRole) ?? -1) >= 0
  );
}

async function canCloseTicket(member, guild) {
  if (!member || !guild) return false;
  if (await isStaffMember(member, guild)) return true;
  return member.permissions?.has(PermissionFlagsBits.ManageChannels) || false;
}

// ================= Quick Greeting Helper =================

function isTicketChannel(channel, guildId) {
  if (!channel) return false;

  const ticketsData = loadTicketsData();
  const guildTickets = ticketsData.openTickets?.[guildId] || {};
  if (Object.values(guildTickets).includes(channel.id)) {
    return true;
  }

  const chName = (channel.name || '').trim().toLowerCase();
  if (chName.startsWith('ticket-')) return true;

  const parentName = (channel.parent?.name || '').trim();
  if (parentName === TICKETS_CONTAINER_NAME.trim()) return true;

  return false;
}

function isGreetingBlockedChannel(channel, guildId) {
  if (!channel) return true;
  if (isTicketChannel(channel, guildId)) return true;

  const name = (channel.name || '').trim();
  return GREETING_BLOCKED_CHANNEL_NAMES.has(name);
}

function normalizeGreetingText(raw) {
  return String(raw || '')
    .replace(/<@!?\d+>/g, '')
    .replace(/[ًٌٍَُِّْـ.,!?؟!…"'()[\]{}]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function getGreetingReply(rawContent) {
  const clean = normalizeGreetingText(rawContent);
  if (!clean) return null;

  if (
    clean === 'السلام عليكم' ||
    clean === 'السلام عليكم ورحمة الله وبركاته'
  ) {
    return 'وعليكم السلام ورحمة الله وبركاته';
  }

  if (clean === 'هلا') {
    return 'هلا والله فيك';
  }

  return null;
}

// ================= Gemini AI Helper =================

async function askGeminiForMessage(message) {
  const botId = client.user?.id;
  const cleanedContent = message.content
    .replace(new RegExp(`<@!?${botId}>`, 'g'), '')
    .trim();

  let referencedText = '';
  if (message.reference?.messageId) {
    const refMsg = await message.channel.messages
      .fetch(message.reference.messageId)
      .catch(() => null);
    if (refMsg) {
      const refBody =
        refMsg.content?.trim() ||
        refMsg.embeds?.[0]?.description?.trim() ||
        refMsg.embeds?.[0]?.title?.trim() ||
        '';
      if (refBody) {
        referencedText = refBody.slice(0, 1200);
      }
    }
  }

  const userPrompt = cleanedContent || (referencedText ? 'اشرح أو رد على هذه الرسالة.' : '');
  if (!userPrompt && !referencedText) {
    return 'أهلاً بك يا مولاي السلطان، اكتب سؤالك وسأجيبك فوراً.';
  }

  const finalContents = referencedText
    ? `الرسالة المرجعية:\n"""\n${referencedText}\n"""\n\nطلب المستخدم (${message.author.username}):\n${userPrompt}`
    : `سؤال المستخدم (${message.author.username}):\n${userPrompt}`;

  const response = await ai.models.generateContent({
    model: 'gemini-3.5-flash-lite',
    contents: finalContents,
    config: {
      systemInstruction:
        'أنت مساعد ذكي ومفيد داخل سيرفر ديسكورد. أجب بلغة المستخدم بوضوح وسرعة واختصار مناسب لديسكورد دون إطالة مملة.',
    },
  });

  return (response.text || '').trim() || 'لم أتمكن من صياغة رد الآن.';
}

async function sendLongReply(message, text) {
  const chunkSize = 2000;
  for (let i = 0; i < text.length; i += chunkSize) {
    const part = text.slice(i, i + chunkSize);
    if (i === 0) {
      await message.reply({ content: part, allowedMentions: { repliedUser: false } });
    } else {
      await message.channel.send({ content: part });
    }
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

function resolveLogoEmoji(guild) {
  const custom = guild?.emojis?.cache?.find(
    (e) => e.name && e.name.toLowerCase() === 'logomodified'
  );
  return custom ? custom.toString() : ':LOGOmodified:';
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

function loadStreakData() {
  if (!fs.existsSync(STREAK_FILE)) {
    return { guilds: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(STREAK_FILE, 'utf8'));
    return {
      guilds: parsed.guilds && typeof parsed.guilds === 'object' ? parsed.guilds : {},
    };
  } catch {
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

  if (changed || !fs.existsSync(STREAK_FILE)) {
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
  let streakIncreased = false;

  if (!record.lastStreakDay) {
    record.streak = 1;
    record.lastStreakDay = todayKey;
    streakIncreased = true;
  } else if (record.lastStreakDay === todayKey) {
    // Already counted streak today
  } else if (
    record.lastStreakDay === yesterdayKey ||
    (record.lastActiveAt && now - record.lastActiveAt <= STREAK_GRACE_MS)
  ) {
    record.streak = (record.streak || 0) + 1;
    record.lastStreakDay = todayKey;
    streakIncreased = true;
  } else {
    record.streak = 1;
    record.lastStreakDay = todayKey;
    record.lastAnnouncedStreak = 0;
    streakIncreased = true;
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

function buildTicketPermissionOverwrites(guild, openerId, staffRole) {
  const overwrites = [
    {
      id: guild.roles.everyone.id,
      deny: [PermissionFlagsBits.ViewChannel],
    },
    {
      id: client.user.id,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.ManageChannels,
      ],
    },
    {
      id: openerId,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.AttachFiles,
        PermissionFlagsBits.EmbedLinks,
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
        PermissionFlagsBits.AttachFiles,
        PermissionFlagsBits.EmbedLinks,
        PermissionFlagsBits.ManageMessages,
        PermissionFlagsBits.ManageChannels,
      ],
    });
  }

  return overwrites;
}

async function openTicketForMember(interaction) {
  const guild = interaction.guild;
  const opener = interaction.user;
  if (!guild) return;

  const staffRole = await findStaffRole(guild);
  const ticketsData = loadTicketsData();
  ticketsData.openTickets[guild.id] = ticketsData.openTickets[guild.id] || {};

  const existingTicketId = ticketsData.openTickets[guild.id][opener.id];
  if (existingTicketId) {
    const existingChannel =
      guild.channels.cache.get(existingTicketId) ||
      (await guild.channels.fetch(existingTicketId).catch(() => null));
    if (existingChannel) {
      return safeReply(interaction, {
        content: `لديك تيكت مفتوحة بالفعل: <#${existingChannel.id}>`,
        ephemeral: true,
      });
    }
    delete ticketsData.openTickets[guild.id][opener.id];
    saveTicketsData(ticketsData);
  }

  const overwrites = buildTicketPermissionOverwrites(guild, opener.id, staffRole);
  const category = await getOrCreateTicketsCategory(guild, overwrites);

  const safeUsername =
    opener.username
      .toLowerCase()
      .replace(/[^a-z0-9-_]/g, '')
      .slice(0, 16) || opener.id.slice(-6);

  const ticketChannel = await guild.channels
    .create({
      name: `ticket-${safeUsername}`,
      type: ChannelType.GuildText,
      parent: category?.id || null,
      permissionOverwrites: overwrites,
    })
    .catch((err) => {
      console.error('Failed to create ticket channel:', err);
      return null;
    });

  if (!ticketChannel) {
    return safeReply(interaction, {
      content: 'تعذر إنشاء روم التيكت، تأكد من صلاحيات البوت (Manage Channels / Manage Roles).',
      ephemeral: true,
    });
  }

  ticketsData.openTickets[guild.id][opener.id] = ticketChannel.id;
  saveTicketsData(ticketsData);

  const staffMention = staffRole ? `<@&${staffRole.id}>` : `**${STAFF_ROLE_NAME}** (لم يتم العثور على الرول)`;
  const welcomeEmbed = new EmbedBuilder()
    .setTitle('🎫 تيكت جديدة')
    .setColor(0x5865f2)
    .setDescription(
      `أهلاً <@${opener.id}>، تم فتح التيكت بنجاح.\n` +
        `تم ضم وإشعار فريق الإدارة: ${staffMention}\n` +
        `اكتب تفاصيل طلبك هنا وسيقوم أحد أعضاء ${STAFF_ROLE_NAME} بالرد عليك.`
    )
    .setTimestamp();

  const closeRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('ticket_close')
      .setLabel('Close Ticket')
      .setEmoji('🔒')
      .setStyle(ButtonStyle.Danger)
  );

  await ticketChannel.send({
    content: `${opener} ${staffRole ? `<@&${staffRole.id}>` : ''}`.trim(),
    embeds: [welcomeEmbed],
    components: [closeRow],
    allowedMentions: {
      users: [opener.id],
      roles: staffRole ? [staffRole.id] : [],
    },
  });

  return safeReply(interaction, {
    content: `تم فتح التيكت الخاصة بك: <#${ticketChannel.id}>`,
    ephemeral: true,
  });
}

async function closeTicketChannel(interaction) {
  const guild = interaction.guild;
  const channel = interaction.channel;
  if (!guild || !channel) return;

  const member =
    interaction.member && interaction.member.roles?.cache
      ? interaction.member
      : await guild.members.fetch(interaction.user.id).catch(() => null);

  const ticketsData = loadTicketsData();
  const guildTickets = ticketsData.openTickets[guild.id] || {};
  const openerEntry = Object.entries(guildTickets).find(([, chId]) => chId === channel.id);
  const openerId = openerEntry ? openerEntry[0] : null;

  const allowed =
    (openerId && openerId === interaction.user.id) ||
    (await canCloseTicket(member, guild));

  if (!allowed) {
    return safeReply(interaction, {
      content: `ليس لديك صلاحية إغلاق هذه التيكت (مسموح لـ ${STAFF_ROLE_NAME} أو فاتح التيكت فقط).`,
      ephemeral: true,
    });
  }

  if (openerId) {
    delete guildTickets[openerId];
    ticketsData.openTickets[guild.id] = guildTickets;
    saveTicketsData(ticketsData);
  }

  await safeReply(interaction, {
    content: 'سيتم إغلاق وحذف التيكت خلال 5 ثوانٍ...',
    ephemeral: true,
  });

  await channel
    .send(`🔒 تم إغلاق التيكت بواسطة <@${interaction.user.id}>. سيتم حذف الروم خلال 5 ثوانٍ...`)
    .catch(() => null);

  setTimeout(() => {
    channel.delete('Ticket closed').catch((err) => {
      console.error('Failed to delete ticket channel:', err);
    });
  }, 5000);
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
];

async function registerSlashCommands() {
  const token = process.env.DISCORD_TOKEN;
  const clientId = process.env.CLIENT_ID || client.user?.id;
  if (!token || !clientId) return;

  const rest = new REST({ version: '10' }).setToken(token);
  await rest
    .put(Routes.applicationCommands(clientId), {
      body: commands.map((c) => c.toJSON()),
    })
    .catch((err) => console.error('Failed to register slash commands:', err));
}

client.once('clientReady', async () => {
  console.log(`Logged in as ${client.user.tag}`);
  await registerSlashCommands();
  await ensureTicketPanels();

  for (const [, guild] of client.guilds.cache) {
    await seedAllGuildMembers(guild);
    await updateStreakChannelBoard(guild);
  }

  for (const g of loadGiveaways()) {
    if (!g.ended) scheduleGiveaway(g);
  }
});

const WELCOME_GIF_FILE = path.join(__dirname, 'giphy.gif');

client.on('guildMemberAdd', async (member) => {
  if (!member?.guild || member.user?.bot) return;

  const welcomeChannel = member.guild.channels.cache.find(
    (ch) => ch.type === ChannelType.GuildText && ch.name.trim() === WELCOME_CHANNEL_NAME
  );
  if (welcomeChannel) {
    const logoEmoji = resolveLogoEmoji(member.guild);
    const payload = {
      content: `اهلا فيك <@${member.id}> نورت الدنيا ${logoEmoji}`,
      allowedMentions: { users: [member.id] },
    };

    if (fs.existsSync(WELCOME_GIF_FILE)) {
      payload.files = [WELCOME_GIF_FILE];
    }

    await welcomeChannel.send(payload).catch(() => null);
  }

  const memberChannel = member.guild.channels.cache.find(
    (ch) => ch.type === ChannelType.GuildText && ch.name.trim() === MEMBER_CHANNEL_NAME
  );
  if (memberChannel) {
    await memberChannel
      .send(`أهلاً بك <@${member.id}> في **${member.guild.name}**!`)
      .catch(() => null);
  }
});

client.on('interactionCreate', async (interaction) => {
  if (interaction.isButton()) {
    if (interaction.customId === 'ticket_open') {
      return openTicketForMember(interaction);
    }
    if (interaction.customId === 'ticket_close') {
      return closeTicketChannel(interaction);
    }
  }

  if (interaction.isModalSubmit() && interaction.customId === 'msgasbot_modal') {
    const targetChannelId = msgAsBotChannels.get(interaction.user.id) || interaction.channelId;
    const targetChannel = await interaction.guild?.channels.fetch(targetChannelId).catch(() => null);
    const content = interaction.fields.getTextInputValue('msgasbot_content');

    if (!targetChannel || !targetChannel.isTextBased()) {
      return safeReply(interaction, { content: 'لم يتم العثور على الروم المستهدف.', ephemeral: true });
    }

    await targetChannel.send({ content });
    return safeReply(interaction, { content: 'تم إرسال الرسالة بنجاح.', ephemeral: true });
  }

  if (!interaction.isChatInputCommand()) return;

  const { commandName } = interaction;

  if (commandName === 'ping') {
    return safeReply(interaction, `Pong! API Latency: ${Math.round(client.ws.ping)}ms`);
  }

  if (commandName === 'msgasbot') {
    const ch = interaction.options.getChannel('channel') || interaction.channel;
    msgAsBotChannels.set(interaction.user.id, ch.id);

    const modal = new ModalBuilder()
      .setCustomId('msgasbot_modal')
      .setTitle('Send Message as Bot');

    const input = new TextInputBuilder()
      .setCustomId('msgasbot_content')
      .setLabel('Message Content')
      .setStyle(TextInputStyle.Paragraph)
      .setRequired(true);

    modal.addComponents(new ActionRowBuilder().addComponents(input));
    return interaction.showModal(modal);
  }

  if (commandName === 'streak') {
    const targetUser = interaction.options.getUser('user') || interaction.user;
    const data = loadStreakData();
    const record = data.guilds?.[interaction.guildId]?.users?.[targetUser.id];
    const xp = record?.xp || 0;
    const level = calculateLevelFromXp(xp);
    const streak = record?.streak || 0;
    const messages = record?.messages || 0;

    return safeReply(
      interaction,
      `📊 **${targetUser.username}** — 🔥 الستريك: **${streak}** | ⭐ اللفل: **${level}/${MAX_LEVEL}** | ✨ XP: **${xp}** | 💬 الرسائل: **${messages}**`
    );
  }

  if (commandName === 'clear') {
    const sub = interaction.options.getSubcommand();
    if (sub === 'msgs') {
      const amount = interaction.options.getInteger('amount');
      const deleted = await interaction.channel.bulkDelete(amount, true).catch(() => null);
      return safeReply(interaction, {
        content: `تم حذف ${deleted?.size || 0} رسالة.`,
        ephemeral: true,
      });
    }
  }

  if (commandName === 'kick') {
    const user = interaction.options.getUser('user');
    const member = await interaction.guild.members.fetch(user.id).catch(() => null);
    if (!member) return safeReply(interaction, { content: 'العضو غير موجود.', ephemeral: true });
    await member.kick().catch(() => null);
    return safeReply(interaction, `تم طرد ${user.tag}.`);
  }

  if (commandName === 'ban') {
    const user = interaction.options.getUser('user');
    await interaction.guild.members.ban(user.id).catch(() => null);
    return safeReply(interaction, `تم حظر ${user.tag}.`);
  }

  if (commandName === 'timeout') {
    const user = interaction.options.getUser('user');
    const durationStr = interaction.options.getString('duration') || '10m';
    const ms = parseDuration(durationStr);
    if (!ms) {
      return safeReply(interaction, { content: 'صيغة المدة غير صحيحة.', ephemeral: true });
    }
    const member = await interaction.guild.members.fetch(user.id).catch(() => null);
    if (!member) return safeReply(interaction, { content: 'العضو غير موجود.', ephemeral: true });
    await member.timeout(ms).catch(() => null);
    return safeReply(interaction, `تم إعطاء تايم أوت لـ ${user.tag} لمدة ${durationStr}.`);
  }

  if (commandName === 'warn') {
    const user = interaction.options.getUser('user');
    const reason = interaction.options.getString('reason') || 'بدون سبب';
    const warnings = loadWarnings();
    warnings.guilds[interaction.guildId] = warnings.guilds[interaction.guildId] || {};
    warnings.guilds[interaction.guildId][user.id] =
      warnings.guilds[interaction.guildId][user.id] || [];
    warnings.guilds[interaction.guildId][user.id].push({
      reason,
      by: interaction.user.id,
      at: Date.now(),
    });
    saveWarnings(warnings);
    return safeReply(interaction, `تم تحذير <@${user.id}> — السبب: ${reason}`);
  }

  if (commandName === 'hype') {
    const user = interaction.options.getUser('user');
    const data = loadStreakData();
    data.guilds[interaction.guildId] = data.guilds[interaction.guildId] || {
      boardMessageId: null,
      users: {},
    };
    const record = ensureMemberStreakRecord(data.guilds[interaction.guildId], user.id, user.username);
    const currentLevel = calculateLevelFromXp(record.xp || 0);
    const nextLevel = Math.min(MAX_LEVEL, currentLevel + 1);
    record.xp = Math.max(record.xp || 0, totalXpForLevel(nextLevel));
    record.level = nextLevel;
    saveStreakData(data);
    scheduleStreakBoardUpdate(interaction.guild);
    return safeReply(interaction, `🔥 تم رفع لفل <@${user.id}> إلى **${nextLevel}**!`);
  }

  if (commandName === 'addrole') {
    const user = interaction.options.getUser('user');
    const role = interaction.options.getRole('role');
    const member = await interaction.guild.members.fetch(user.id).catch(() => null);
    if (!member) return safeReply(interaction, { content: 'العضو غير موجود.', ephemeral: true });
    await member.roles.add(role.id).catch(() => null);
    return safeReply(interaction, `تم إعطاء رول ${role.name} لـ <@${user.id}>.`);
  }

  if (commandName === 'gstart') {
    if (!(await canManageGiveaway(interaction))) {
      return safeReply(interaction, {
        content: `هذا الأمر مخصص فقط لأصحاب رول **${EVENT_ROLE_NAME}**.`,
        ephemeral: true,
      });
    }
    const timeStr = interaction.options.getString('time');
    const winnersCount = interaction.options.getInteger('winners');
    const prize = interaction.options.getString('prize');
    const channel = interaction.options.getChannel('channel') || interaction.channel;
    const emoji = interaction.options.getString('emoji') || '🎉';
    const durationMs = parseDuration(timeStr);

    if (!durationMs) {
      return safeReply(interaction, { content: 'مدة القيف أواي غير صحيحة.', ephemeral: true });
    }

    const record = await createGiveawayRecord({
      guild: interaction.guild,
      channel,
      hostId: interaction.user.id,
      durationMs,
      winnersCount,
      prize,
      emoji,
    });

    return safeReply(interaction, {
      content: `تم إطلاق القيف أواي في <#${channel.id}> (ID: \`${record.id}\`).`,
      ephemeral: true,
    });
  }

  if (commandName === 'gcreate') {
    if (!(await canManageGiveaway(interaction))) {
      return safeReply(interaction, {
        content: `هذا الأمر مخصص فقط لأصحاب رول **${EVENT_ROLE_NAME}**.`,
        ephemeral: true,
      });
    }
    const channel = interaction.options.getChannel('channel') || interaction.channel;
    pendingGiveawaySetups.set(interaction.user.id, channel.id);
    return safeReply(interaction, {
      content: `استخدم \`/gstart\` لإطلاق القيف أواي في <#${channel.id}> مع تحديد المدة والجائزة.`,
      ephemeral: true,
    });
  }
});

client.on('messageCreate', async (message) => {
  if (!message.guild || message.author.bot) return;

  const lastXp = xpCooldowns.get(message.author.id) || 0;
  if (Date.now() - lastXp >= XP_COOLDOWN_MS) {
    xpCooldowns.set(message.author.id, Date.now());
    await recordMemberActivity(message.guild, message.author, { xpGain: 15, countMessage: true });
  }

  if (!isGreetingBlockedChannel(message.channel, message.guild.id)) {
    const greetingReply = getGreetingReply(message.content);
    if (greetingReply) {
      await message.reply({ content: greetingReply, allowedMentions: { repliedUser: false } }).catch(() => null);
    }
  }

  const botMentioned = client.user && message.mentions.has(client.user.id);
  if (botMentioned) {
    const lastAi = aiCooldowns.get(message.author.id) || 0;
    if (Date.now() - lastAi < AI_COOLDOWN_MS) return;
    aiCooldowns.set(message.author.id, Date.now());

    const replyText = await askGeminiForMessage(message).catch(() => 'حدث خطأ أثناء الاتصال بالذكاء الاصطناعي.');
    await sendLongReply(message, replyText).catch(() => null);
  }
});

if (!process.env.DISCORD_TOKEN) {
  console.error('DISCORD_TOKEN is missing in .env');
  process.exit(1);
}

client.login(process.env.DISCORD_TOKEN);
