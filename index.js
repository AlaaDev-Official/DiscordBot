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

const routerApiKey = process.env.ROUTER_API_KEY;
const routerBaseUrl = (process.env.ROUTER_BASE_URL || 'https://agentrouter.org/v1').replace(/\/+$/, '');
const routerModel = process.env.ROUTER_MODEL || 'deepseek-v4.1-flash';

const GIVEAWAYS_FILE = path.join(__dirname, 'giveaways.json');
const TICKETS_FILE = path.join(__dirname, 'tickets.json');
const STREAK_FILE = path.join(__dirname, 'streak.json');
const WARNINGS_FILE = path.join(__dirname, 'warnings.json');

const TICKET_PANEL_CHANNEL_NAME = '🎫・𝐓𝐢𝐜𝐤𝐞𝐭・🎫';
const TICKETS_CONTAINER_NAME = '╭・🎫・『 𝐓𝐈𝐂𝐊𝐄𝐓𝐒 』';
const STREAK_CHANNEL_NAME = '🔥・الستريك・🔥';
const EVENT_ROLE_NAME = 'event creators';
const STAFF_ROLE_NAME = 'staff';

const MAX_LEVEL = 100;
const DAY_MS = 24 * 60 * 60 * 1000;
const STREAK_GRACE_MS = 48 * 60 * 60 * 1000;
const XP_COOLDOWN_MS = 15 * 1000;
const AI_COOLDOWN_MS = 6 * 1000;
const AI_TIMEOUT_MS = 20 * 1000;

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

// ================= Router Helper =================

async function askRouterForMessage(message) {
  if (!routerApiKey || !routerBaseUrl) {
    return 'إعدادات الراوتر غير مضبوطة في Fly.io Secrets (تحقق من ROUTER_API_KEY و ROUTER_BASE_URL).';
  }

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
        referencedText = refBody.slice(0, 800);
      }
    }
  }

  const userPrompt = cleanedContent || (referencedText ? 'اشرح أو رد باختصار على هذه الرسالة.' : '');
  if (!userPrompt && !referencedText) {
    return 'أهلاً بك يا مولاي السلطان، اكتب سؤالك وسأجيبك فوراً.';
  }

  const finalUserMessage = referencedText
    ? `الرسالة المرجعية:\n"""\n${referencedText}\n"""\n\nطلب المستخدم (${message.author.username}):\n${userPrompt}`
    : `سؤال المستخدم (${message.author.username}):\n${userPrompt}`;

  let endpoint = `${routerBaseUrl}/v1/chat/completions`;
  if (routerBaseUrl.endsWith('/chat/completions')) {
    endpoint = routerBaseUrl;
  } else if (routerBaseUrl.endsWith('/v1')) {
    endpoint = `${routerBaseUrl}/chat/completions`;
  }

  const res = await fetch(endpoint, {
    method: 'POST',
    signal: AbortSignal.timeout(AI_TIMEOUT_MS),
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${routerApiKey}`,
    },
    body: JSON.stringify({
      model: routerModel,
      max_tokens: 450,
      temperature: 0.6,
      messages: [
        {
          role: 'system',
          content:
            'أنت مساعد ذكي ومفيد داخل سيرفر ديسكورد. أجب بلغة المستخدم بوضوح وسرعة واختصار مناسب لديسكورد دون إطالة مملة.',
        },
        {
          role: 'user',
          content: finalUserMessage,
        },
      ],
    }),
  });

  if (!res.ok) {
    const errBody = await res.text().catch(() => '');
    throw new Error(`Router HTTP ${res.status}: ${errBody.slice(0, 300)}`);
  }

  const data = await res.json();
  const reply = data?.choices?.[0]?.message?.content;
  return (typeof reply === 'string' ? reply.trim() : '') || 'لم أتمكن من صياغة رد الآن.';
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

  const token = process.env.DISCORD_TOKEN;
  const clientId = process.env.CLIENT_ID || client.user.id;
  if (token && clientId) {
    const rest = new REST({ version: '10' }).setToken(token);
    await rest
      .put(Routes.applicationCommands(clientId), { body: commands })
      .then(() => console.log('Slash commands registered successfully.'))
      .catch((err) => console.error('Failed to register slash commands:', err));
  }

  for (const [, guild] of client.guilds.cache) {
    await seedAllGuildMembers(guild);
    await updateStreakChannelBoard(guild);
  }

  await ensureTicketPanels();

  const giveaways = loadGiveaways();
  for (const g of giveaways) {
    if (!g.ended) {
      if (g.endTime <= Date.now()) {
        await finishGiveaway(g.id, false);
      } else {
        scheduleGiveaway(g);
      }
    }
  }
});

client.on('guildMemberAdd', async (member) => {
  if (!member?.guild || member.user?.bot) return;
  const data = loadStreakData();
  if (!data.guilds[member.guild.id]) {
    data.guilds[member.guild.id] = { boardMessageId: null, users: {} };
  }
  ensureMemberStreakRecord(data.guilds[member.guild.id], member.id, member.user.username);
  saveStreakData(data);
  scheduleStreakBoardUpdate(member.guild);
});

client.on('messageCreate', async (message) => {
  if (!message.guild || message.author?.bot) return;

  const now = Date.now();
  const lastXp = xpCooldowns.get(message.author.id) || 0;
  if (now - lastXp >= XP_COOLDOWN_MS) {
    xpCooldowns.set(message.author.id, now);
    await recordMemberActivity(message.guild, message.author, {
      xpGain: 15,
      countMessage: true,
    });
  } else {
    const data = loadStreakData();
    if (!data.guilds[message.guild.id]) {
      data.guilds[message.guild.id] = { boardMessageId: null, users: {} };
    }
    const rec = ensureMemberStreakRecord(
      data.guilds[message.guild.id],
      message.author.id,
      message.author.username,
      now
    );
    rec.messages = (rec.messages || 0) + 1;
    rec.lastActiveAt = now;
    saveStreakData(data);
    scheduleStreakBoardUpdate(message.guild);
  }

  const isMentioned = message.mentions.has(client.user);
  let isReplyToBot = false;

  if (message.reference?.messageId) {
    const refMsg = await message.channel.messages
      .fetch(message.reference.messageId)
      .catch(() => null);
    if (refMsg && refMsg.author?.id === client.user?.id) {
      isReplyToBot = true;
    }
  }

  if (!isMentioned && !isReplyToBot) return;

  const lastAi = aiCooldowns.get(message.author.id) || 0;
  if (now - lastAi < AI_COOLDOWN_MS) {
    const waitSec = Math.ceil((AI_COOLDOWN_MS - (now - lastAi)) / 1000);
    await message
      .reply({
        content: `انتظر ${waitSec} ثانية قبل إرسال سؤال آخر.`,
        allowedMentions: { repliedUser: false },
      })
      .catch(() => null);
    return;
  }
  aiCooldowns.set(message.author.id, now);

  await message.channel.sendTyping().catch(() => null);

  try {
    const routerReply = await askRouterForMessage(message);
    await sendLongReply(message, routerReply);
  } catch (err) {
    console.error('Router reply error:', err);
    await message
      .reply({
        content: 'تعذر الحصول على رد حالياً، حاول مرة أخرى بعد قليل.',
        allowedMentions: { repliedUser: false },
      })
      .catch(() => null);
  }
});

client.on('interactionCreate', async (interaction) => {
  if (interaction.isButton()) {
    if (interaction.customId === 'ticket_open') {
      const ticketsData = loadTicketsData();
      const existingTicketId = ticketsData.openTickets[interaction.user.id];
      if (existingTicketId) {
        const existingCh = interaction.guild?.channels.cache.get(existingTicketId);
        if (existingCh) {
          return safeReply(interaction, {
            content: `لديك تيكت مفتوح بالفعل: <#${existingCh.id}>`,
            ephemeral: true,
          });
        }
        delete ticketsData.openTickets[interaction.user.id];
        saveTicketsData(ticketsData);
      }

      const guild = interaction.guild;
      if (!guild) return;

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
          .slice(0, 16) || 'member';

      const ticketChannel = await guild.channels
        .create({
          name: `ticket-${safeName}`,
          type: ChannelType.GuildText,
          parent: category?.id || null,
          permissionOverwrites: overwrites,
        })
        .catch(() => null);

      if (!ticketChannel) {
        return safeReply(interaction, {
          content: 'حدث خطأ أثناء إنشاء قناة التيكت.',
          ephemeral: true,
        });
      }

      ticketsData.openTickets[interaction.user.id] = ticketChannel.id;
      saveTicketsData(ticketsData);

      const closeBtn = new ButtonBuilder()
        .setCustomId('ticket_close')
        .setLabel('Close Ticket')
        .setEmoji('🔒')
        .setStyle(ButtonStyle.Danger);

      const row = new ActionRowBuilder().addComponents(closeBtn);

      await ticketChannel.send({
        content: `مرحباً <@${interaction.user.id}>${staffRole ? ` • <@&${staffRole.id}>` : ''}`,
        embeds: [
          new EmbedBuilder()
            .setTitle('🎫 تيكت جديدة')
            .setColor(0x5865f2)
            .setDescription('اشرح طلبك أو مشكلتك هنا وسيقوم فريق الإدارة بالرد عليك.'),
        ],
        components: [row],
      });

      return safeReply(interaction, {
        content: `تم فتح التيكت الخاصة بك: <#${ticketChannel.id}>`,
        ephemeral: true,
      });
    }

    if (interaction.customId === 'ticket_close') {
      if (!canCloseTicket(interaction.member, interaction.guild)) {
        return safeReply(interaction, {
          content: 'ليس لديك صلاحية إغلاق هذه التيكت.',
          ephemeral: true,
        });
      }

      const ticketsData = loadTicketsData();
      for (const [uid, chId] of Object.entries(ticketsData.openTickets)) {
        if (chId === interaction.channelId) {
          delete ticketsData.openTickets[uid];
        }
      }
      saveTicketsData(ticketsData);

      await safeReply(interaction, {
        content: 'سيتم إغلاق التيكت وحذف القناة خلال 3 ثوانٍ...',
        ephemeral: true,
      });

      setTimeout(() => {
        interaction.channel?.delete().catch(() => null);
      }, 3000);
      return;
    }

    if (interaction.customId.startsWith('gcreate_continue_')) {
      const setupKey = interaction.customId.replace('gcreate_continue_', '');
      const pending = pendingGiveawaySetups.get(setupKey);
      if (!pending || pending.userId !== interaction.user.id) {
        return safeReply(interaction, {
          content: 'انتهت جلسة إعداد الجيف أواي، أعد استخدام `/gcreate`.',
          ephemeral: true,
        });
      }

      const modal = new ModalBuilder()
        .setCustomId(`gcreate_modal_${setupKey}`)
        .setTitle('إعداد الجيف أواي');

      const durationInput = new TextInputBuilder()
        .setCustomId('gw_duration')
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
        new ActionRowBuilder().addComponents(durationInput),
        new ActionRowBuilder().addComponents(winnersInput),
        new ActionRowBuilder().addComponents(prizeInput),
        new ActionRowBuilder().addComponents(emojiInput)
      );

      return interaction.showModal(modal);
    }
  }

  if (interaction.isModalSubmit()) {
    if (interaction.customId === 'msgasbot_modal') {
      const targetChannelId = msgAsBotChannels.get(interaction.user.id) || interaction.channelId;
      msgAsBotChannels.delete(interaction.user.id);
      const text = interaction.fields.getTextInputValue('bot_msg_input');
      const targetCh = await interaction.guild?.channels.fetch(targetChannelId).catch(() => null);
      if (!targetCh || !targetCh.isTextBased()) {
        return safeReply(interaction, { content: 'القناة غير متاحة.', ephemeral: true });
      }
      await targetCh.send({ content: text });
      return safeReply(interaction, { content: 'تم إرسال الرسالة بنجاح.', ephemeral: true });
    }

    if (interaction.customId.startsWith('gcreate_modal_')) {
      const setupKey = interaction.customId.replace('gcreate_modal_', '');
      const pending = pendingGiveawaySetups.get(setupKey);
      pendingGiveawaySetups.delete(setupKey);

      if (!pending || pending.userId !== interaction.user.id) {
        return safeReply(interaction, { content: 'انتهت الجلسة.', ephemeral: true });
      }

      const durationStr = interaction.fields.getTextInputValue('gw_duration');
      const winnersNum = parseInt(interaction.fields.getTextInputValue('gw_winners'), 10);
      const prize = interaction.fields.getTextInputValue('gw_prize');
      const emoji = interaction.fields.getTextInputValue('gw_emoji') || '🎉';

      const durationMs = parseDuration(durationStr);
      if (!durationMs || !Number.isFinite(winnersNum) || winnersNum < 1) {
        return safeReply(interaction, {
          content: 'تأكد من صحة المدة وعدد الفائزين.',
          ephemeral: true,
        });
      }

      const targetChannel =
        (await interaction.guild?.channels.fetch(pending.channelId).catch(() => null)) ||
        interaction.channel;

      await createGiveawayRecord({
        guild: interaction.guild,
        channel: targetChannel,
        hostId: interaction.user.id,
        durationMs,
        winnersCount: winnersNum,
        prize,
        emoji,
        isDrop: false,
      });

      return safeReply(interaction, {
        content: `تم إطلاق الجيف أواي في <#${targetChannel.id}>.`,
        ephemeral: true,
      });
    }
  }

  if (!interaction.isChatInputCommand()) return;

  const { commandName } = interaction;

  if (commandName === 'ping') {
    const apiPing = Math.round(client.ws.ping);
    return safeReply(interaction, `🏓 Pong! WS Ping: **${apiPing}ms**`);
  }

  if (commandName === 'msgasbot') {
    const targetCh = interaction.options.getChannel('channel') || interaction.channel;
    msgAsBotChannels.set(interaction.user.id, targetCh.id);

    const modal = new ModalBuilder()
      .setCustomId('msgasbot_modal')
      .setTitle('إرسال رسالة باسم البوت');

    const input = new TextInputBuilder()
      .setCustomId('bot_msg_input')
      .setLabel('نص الرسالة')
      .setStyle(TextInputStyle.Paragraph)
      .setRequired(true);

    modal.addComponents(new ActionRowBuilder().addComponents(input));
    return interaction.showModal(modal);
  }

  if (commandName === 'streak') {
    const targetUser = interaction.options.getUser('user') || interaction.user;
    const data = loadStreakData();
    const guildStore = data.guilds[interaction.guildId] || { users: {} };
    const info = guildStore.users?.[targetUser.id] || {
      xp: 0,
      streak: 0,
      bestStreak: 0,
      messages: 0,
    };
    const level = calculateLevelFromXp(info.xp || 0);
    const nextLvl = Math.min(MAX_LEVEL, level + 1);
    const nextXp = totalXpForLevel(nextLvl);

    const embed = new EmbedBuilder()
      .setTitle(`📊 إحصائيات ${targetUser.username}`)
      .setColor(0xff6b00)
      .addFields(
        { name: '🔥 الستريك الحالي', value: `${info.streak || 0} يوم`, inline: true },
        { name: '🏆 أعلى ستريك', value: `${info.bestStreak || 0} يوم`, inline: true },
        { name: '💬 الرسائل', value: `${info.messages || 0}`, inline: true },
        {
          name: '⚡ المستوى والخبرة',
          value: `لفل **${level}** / ${MAX_LEVEL} (${info.xp || 0} / ${nextXp} XP)`,
          inline: false,
        }
      );

    return safeReply(interaction, { embeds: [embed] });
  }

  if (commandName === 'clear') {
    const sub = interaction.options.getSubcommand();
    if (sub === 'msgs') {
      const amount = interaction.options.getInteger('amount', true);
      const deleted = await interaction.channel?.bulkDelete(amount, true).catch(() => null);
      return safeReply(interaction, {
        content: `تم حذف **${deleted?.size ?? 0}** رسالة.`,
        ephemeral: true,
      });
    }
  }

  if (commandName === 'kick') {
    const user = interaction.options.getUser('user', true);
    const member = await interaction.guild?.members.fetch(user.id).catch(() => null);
    if (!member) return safeReply(interaction, { content: 'العضو غير موجود.', ephemeral: true });
    await member.kick().catch(() => null);
    return safeReply(interaction, `تم طرد <@${user.id}>.`);
  }

  if (commandName === 'ban') {
    const user = interaction.options.getUser('user', true);
    await interaction.guild?.members.ban(user.id).catch(() => null);
    return safeReply(interaction, `تم حظر <@${user.id}>.`);
  }

  if (commandName === 'timeout') {
    const user = interaction.options.getUser('user', true);
    const durationStr = interaction.options.getString('duration') || '10m';
    const ms = parseDuration(durationStr);
    if (!ms) {
      return safeReply(interaction, { content: 'صيغة المدة غير صحيحة.', ephemeral: true });
    }
    const member = await interaction.guild?.members.fetch(user.id).catch(() => null);
    if (!member) return safeReply(interaction, { content: 'العضو غير موجود.', ephemeral: true });
    await member.timeout(ms).catch(() => null);
    return safeReply(interaction, `تم إعطاء تايم أوت لـ <@${user.id}> لمدة **${durationStr}**.`);
  }

  if (commandName === 'warn') {
    const user = interaction.options.getUser('user', true);
    const reason = interaction.options.getString('reason') || 'بدون سبب محدد';
    const warnings = loadWarnings();
    if (!warnings.guilds[interaction.guildId]) {
      warnings.guilds[interaction.guildId] = {};
    }
    if (!warnings.guilds[interaction.guildId][user.id]) {
      warnings.guilds[interaction.guildId][user.id] = [];
    }
    warnings.guilds[interaction.guildId][user.id].push({
      reason,
      by: interaction.user.id,
      at: Date.now(),
    });
    saveWarnings(warnings);
    const count = warnings.guilds[interaction.guildId][user.id].length;
    return safeReply(
      interaction,
      `تم تحذير <@${user.id}> (إجمالي التحذيرات: **${count}**) — السبب: ${reason}`
    );
  }

  if (commandName === 'hype') {
    const user = interaction.options.getUser('user', true);
    const data = loadStreakData();
    if (!data.guilds[interaction.guildId]) {
      data.guilds[interaction.guildId] = { boardMessageId: null, users: {} };
    }
    const rec = ensureMemberStreakRecord(data.guilds[interaction.guildId], user.id, user.username);
    const currentLvl = calculateLevelFromXp(rec.xp || 0);
    const targetLvl = Math.min(MAX_LEVEL, currentLvl + 1);
    rec.xp = Math.max(rec.xp || 0, totalXpForLevel(targetLvl));
    rec.level = targetLvl;
    saveStreakData(data);
    scheduleStreakBoardUpdate(interaction.guild);
    return safeReply(interaction, `✨ تم إعطاء هايب لـ <@${user.id}> ورفع لفله إلى **${targetLvl}**!`);
  }

  if (commandName === 'addrole') {
    const user = interaction.options.getUser('user', true);
    const role = interaction.options.getRole('role', true);
    const member = await interaction.guild?.members.fetch(user.id).catch(() => null);
    if (!member) return safeReply(interaction, { content: 'العضو غير موجود.', ephemeral: true });
    await member.roles.add(role.id).catch(() => null);
    return safeReply(interaction, `تم إعطاء الرول **${role.name}** لـ <@${user.id}>.`);
  }

  if (commandName === 'gcreate') {
    if (!canManageGiveaway(interaction)) {
      return safeReply(interaction, { content: 'ليس لديك صلاحية إنشاء جيف أواي.', ephemeral: true });
    }
    const ch = interaction.options.getChannel('channel') || interaction.channel;
    const key = `${interaction.user.id}_${Date.now()}`;
    pendingGiveawaySetups.set(key, { userId: interaction.user.id, channelId: ch.id });

    const btn = new ButtonBuilder()
      .setCustomId(`gcreate_continue_${key}`)
      .setLabel('إدخال تفاصيل الجيف أواي')
      .setStyle(ButtonStyle.Success);

    return safeReply(interaction, {
      content: `اضغط الزر لإدخال تفاصيل الجيف أواي في <#${ch.id}>:`,
      components: [new ActionRowBuilder().addComponents(btn)],
      ephemeral: true,
    });
  }

  if (commandName === 'gstart' || commandName === 'gdrop') {
    if (!canManageGiveaway(interaction)) {
      return safeReply(interaction, { content: 'ليس لديك صلاحية إطلاق جيف أواي.', ephemeral: true });
    }
    const timeStr = interaction.options.getString('time', true);
    const winnersCount = interaction.options.getInteger('winners', true);
    const prize = interaction.options.getString('prize', true);
    const channel = interaction.options.getChannel('channel') || interaction.channel;
    const emoji = interaction.options.getString('emoji') || '🎉';
    const ms = parseDuration(timeStr);

    if (!ms) {
      return safeReply(interaction, { content: 'مدة غير صالحة.', ephemeral: true });
    }

    await createGiveawayRecord({
      guild: interaction.guild,
      channel,
      hostId: interaction.user.id,
      durationMs: ms,
      winnersCount,
      prize,
      emoji,
      isDrop: commandName === 'gdrop',
    });

    return safeReply(interaction, {
      content: `تم بدء الجيف أواي في <#${channel.id}>.`,
      ephemeral: true,
    });
  }

  if (commandName === 'gend' || commandName === 'greroll') {
    if (!canManageGiveaway(interaction)) {
      return safeReply(interaction, { content: 'ليس لديك صلاحية التحكم بالجيف أواي.', ephemeral: true });
    }
    const gwId = interaction.options.getString('giveaway_id', true);
    const res = await finishGiveaway(gwId, commandName === 'greroll');
    return safeReply(interaction, { content: res.ok ? 'تم التحديث.' : res.message, ephemeral: true });
  }

  if (commandName === 'gdelete') {
    if (!canManageGiveaway(interaction)) {
      return safeReply(interaction, { content: 'ليس لديك صلاحية حذف الجيف أواي.', ephemeral: true });
    }
    const gwId = interaction.options.getString('giveaway_id', true);
    const giveaways = loadGiveaways();
    const idx = giveaways.findIndex((g) => g.id === gwId);
    if (idx === -1) {
      return safeReply(interaction, { content: 'الجيف أواي غير موجود.', ephemeral: true });
    }
    const [removed] = giveaways.splice(idx, 1);
    saveGiveaways(giveaways);
    if (activeTimers.has(gwId)) {
      clearTimeout(activeTimers.get(gwId));
      activeTimers.delete(gwId);
    }
    const ch = await interaction.guild?.channels.fetch(removed.channelId).catch(() => null);
    const msg = ch ? await ch.messages.fetch(removed.messageId).catch(() => null) : null;
    if (msg) await msg.delete().catch(() => null);
    return safeReply(interaction, { content: 'تم حذف الجيف أواي.', ephemeral: true });
  }

  if (commandName === 'glist') {
    const active = loadGiveaways().filter(
      (g) => !g.ended && g.guildId === interaction.guildId
    );
    if (active.length === 0) {
      return safeReply(interaction, { content: 'لا توجد جيف أوايات نشطة حالياً.', ephemeral: true });
    }
    const lines = active.map(
      (g) => `• \`${g.id}\` — **${g.prize}** في <#${g.channelId}> (${formatRemaining(g.endTime)})`
    );
    return safeReply(interaction, { content: lines.join('\n'), ephemeral: true });
  }

  if (commandName === 'giveaway' && interaction.options.getSubcommand() === 'edit') {
    if (!canManageGiveaway(interaction)) {
      return safeReply(interaction, { content: 'ليس لديك صلاحية تعديل الجيف أواي.', ephemeral: true });
    }
    const gwId = interaction.options.getString('giveaway_id', true);
    const winners = interaction.options.getInteger('winners');
    const prize = interaction.options.getString('prize');
    const addTime = interaction.options.getString('add_time');

    const giveaways = loadGiveaways();
    const g = giveaways.find((item) => item.id === gwId);
    if (!g || g.ended) {
      return safeReply(interaction, {
        content: 'الجيف أواي غير موجود أو انتهى بالفعل.',
        ephemeral: true,
      });
    }

    if (winners) g.winnersCount = winners;
    if (prize) g.prize = prize;
    if (addTime) {
      const extraMs = parseDuration(addTime);
      if (extraMs) g.endTime += extraMs;
    }

    saveGiveaways(giveaways);
    scheduleGiveaway(g);

    const ch = await interaction.guild?.channels.fetch(g.channelId).catch(() => null);
    const msg = ch ? await ch.messages.fetch(g.messageId).catch(() => null) : null;
    if (msg) {
      await msg.edit({ embeds: [buildGiveawayEmbed(g, false)] }).catch(() => null);
    }

    return safeReply(interaction, { content: 'تم تعديل الجيف أواي بنجاح.', ephemeral: true });
  }
});

client.login(process.env.DISCORD_TOKEN);
