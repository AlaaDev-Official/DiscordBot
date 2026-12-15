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

const GIVEAWAYS_FILE = path.join(__dirname, 'giveaways.json');
const TICKETS_FILE = path.join(__dirname, 'tickets.json');
const STREAK_FILE = path.join(__dirname, 'streak.json');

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

function ensureMemberStreakRecord(guildStore, userId, username = 'Member', now = Date.now()) {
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
      const before = Boolean(data.guilds[guild.id].users[member.id]);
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
    await updateStreakChannelBoard(guild);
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
          `🎉 مبروك <@${message.author.id}>! وصلت إلى **اللفل ${result.newLevel}** 🔥 (ستريك حالي: **${result.record.streak}**)`
        )
        .catch(() => null);
    }
  } else {
    const data = loadStreakData();
    if (!data.guilds[message.guild.id]) {
      data.guilds[message.guild.id] = { boardMessageId: null, users: {} };
    }
    const rec = ensureMemberStreakRecord(
      data.guilds[message.guild.id],
      message.author.id,
      message.author.username
    );
    rec.messages = (rec.messages || 0) + 1;
    rec.lastActiveAt = Date.now();
    saveStreakData(data);
    scheduleStreakBoardUpdate(message.guild);
  }

  if (message.content === 'السلام عليكم ورحمة الله وبركاته') {
    message.reply('وعليكم السلام ورحمة الله وبركاته.').catch(() => null);
  }
  if (message.content === 'هلا') {
    message.reply('هلا والله فيك').catch(() => null);
  }
  if (message.content === 'السلام عليكم') {
    message.reply('وعليكم السلام').catch(() => null);
  }
});

client.on('interactionCreate', async (interaction) => {
  try {
    if (interaction.isButton() && interaction.guild) {
      if (interaction.customId === 'ticket_open') {
        const ticketsData = loadTicketsData();
        const existingChannelId = ticketsData.openTickets[interaction.user.id];

        if (existingChannelId) {
          const existingCh = await interaction.guild.channels
            .fetch(existingChannelId)
            .catch(() => null);
          if (existingCh) {
            return safeReply(interaction, {
              content: `You already have an open ticket: <#${existingCh.id}>`,
              ephemeral: true,
            });
          }
        }

        const staffRole = interaction.guild.roles.cache.find(
          (r) => r.name.trim().toLowerCase() === STAFF_ROLE_NAME
        );

        const safeUsername =
          interaction.user.username
            .toLowerCase()
            .replace(/[^a-z0-9-_]/g, '')
            .slice(0, 20) || 'user';

        const permissionOverwrites = [
          {
            id: interaction.guild.roles.everyone.id,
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
          permissionOverwrites.push({
            id: staffRole.id,
            allow: [
              PermissionFlagsBits.ViewChannel,
              PermissionFlagsBits.SendMessages,
              PermissionFlagsBits.ReadMessageHistory,
              PermissionFlagsBits.ManageMessages,
            ],
          });
        }

        const category = await getOrCreateTicketsCategory(
          interaction.guild,
          permissionOverwrites
        );

        const ticketChannel = await interaction.guild.channels
          .create({
            name: `ticket-${safeUsername}`,
            type: ChannelType.GuildText,
            parent: category ? category.id : null,
            permissionOverwrites,
          })
          .catch((err) => {
            console.error('Failed to create ticket channel:', err);
            return null;
          });

        if (!ticketChannel) {
          return safeReply(interaction, {
            content: 'Failed to create ticket channel. Please check bot permissions.',
            ephemeral: true,
          });
        }

        ticketsData.openTickets[interaction.user.id] = ticketChannel.id;
        saveTicketsData(ticketsData);

        const closeButton = new ButtonBuilder()
          .setCustomId('ticket_close')
          .setLabel('Close Ticket')
          .setEmoji('🔒')
          .setStyle(ButtonStyle.Danger);

        const row = new ActionRowBuilder().addComponents(closeButton);

        const welcomeEmbed = new EmbedBuilder()
          .setTitle('🎫 Ticket Opened')
          .setColor(0x5865f2)
          .setDescription(
            `Welcome <@${interaction.user.id}>!\n` +
              'Please explain your request clearly (محادثة علاء، تقديم إدارة، حل مشكلة معينة، إلخ).\n\n' +
              'Only **Staff** or higher can close this ticket.'
          );

        await ticketChannel
          .send({
            content: staffRole
              ? `<@${interaction.user.id}> <@&${staffRole.id}>`
              : `<@${interaction.user.id}>`,
            embeds: [welcomeEmbed],
            components: [row],
          })
          .catch(() => null);

        return safeReply(interaction, {
          content: `Your ticket has been created: <#${ticketChannel.id}>`,
          ephemeral: true,
        });
      }

      if (interaction.customId === 'ticket_close') {
        const member =
          interaction.member ||
          (await interaction.guild.members.fetch(interaction.user.id).catch(() => null));

        if (!canCloseTicket(member, interaction.guild)) {
          return safeReply(interaction, {
            content: 'Only staff members with the **Staff** role or higher can close this ticket.',
            ephemeral: true,
          });
        }

        const ticketsData = loadTicketsData();
        for (const [userId, chId] of Object.entries(ticketsData.openTickets)) {
          if (chId === interaction.channel.id) {
            delete ticketsData.openTickets[userId];
          }
        }
        saveTicketsData(ticketsData);

        await safeReply(interaction, 'Closing this ticket in 3 seconds...');
        const targetChannel = interaction.channel;
        setTimeout(() => {
          targetChannel.delete().catch(() => null);
        }, 3000);
        return;
      }
    }

    if (interaction.isModalSubmit() && interaction.customId.startsWith('msgasbot_modal:')) {
      const channelId = interaction.customId.split(':')[1] || interaction.channelId;
      const targetChannel = await interaction.guild.channels.fetch(channelId).catch(() => null);

      if (!targetChannel || !targetChannel.isTextBased()) {
        return safeReply(interaction, {
          content: 'الروم المحدد غير صالح.',
          ephemeral: true,
        });
      }

      const messageText = interaction.fields.getTextInputValue('msg_content').trim();
      if (!messageText) {
        return safeReply(interaction, {
          content: 'لا يمكن إرسال رسالة فارغة.',
          ephemeral: true,
        });
      }

      await targetChannel.send({ content: messageText }).catch((err) => {
        console.error('Failed to send /msgasbot:', err);
      });

      return safeReply(interaction, {
        content: `تم إرسال رسالتك بحساب البوت إلى <#${targetChannel.id}> ✅`,
        ephemeral: true,
      });
    }

    if (interaction.isModalSubmit() && interaction.customId.startsWith('gcreate_modal:')) {
      if (!hasEventCreatorRole(interaction)) {
        return safeReply(interaction, {
          content: 'You need the **Event Creators** role to use giveaway commands.',
          ephemeral: true,
        });
      }

      const channelId = interaction.customId.split(':')[1];
      const channel = await interaction.guild.channels.fetch(channelId).catch(() => null);

      if (!channel || !channel.isTextBased()) {
        return safeReply(interaction, { content: 'Invalid target channel.', ephemeral: true });
      }

      const durationRaw = interaction.fields.getTextInputValue('duration');
      const winnersRaw = interaction.fields.getTextInputValue('winners');
      const prize = interaction.fields.getTextInputValue('prize').trim();
      const emoji = interaction.fields.getTextInputValue('emoji').trim() || '🎉';

      const durationMs = parseDuration(durationRaw);
      const winnersCount = parseInt(winnersRaw, 10);

      if (!durationMs || durationMs < 1000) {
        return safeReply(interaction, {
          content: 'Invalid duration. Use formats like `30s`, `10m`, `2h`, or `1d`.',
          ephemeral: true,
        });
      }

      if (!winnersCount || winnersCount < 1) {
        return safeReply(interaction, {
          content: 'Winners count must be at least 1.',
          ephemeral: true,
        });
      }

      const record = await createGiveawayRecord({
        guild: interaction.guild,
        channel,
        hostId: interaction.user.id,
        durationMs,
        winnersCount,
        prize,
        emoji,
        isDrop: false,
      });

      return safeReply(interaction, {
        content: `Giveaway created in <#${channel.id}>! ID: \`${record.id}\``,
        ephemeral: true,
      });
    }

    if (!interaction.isChatInputCommand() || !interaction.guild) return;

    const cmd = interaction.commandName;

    if (cmd === 'ping') {
      const sent = await safeReply(interaction, { content: 'Pinging...', withResponse: true });
      if (!sent) return;
      const sentTimestamp =
        sent.resource?.message?.createdTimestamp || sent.createdTimestamp || Date.now();
      const roundtrip = Math.max(0, sentTimestamp - interaction.createdTimestamp);
      const apiPing = Math.round(client.ws.ping);
      return safeEditReply(
        interaction,
        `Pong! Latency is **${roundtrip}ms** | API Ping is **${apiPing}ms**.`
      );
    }

    if (cmd === 'msgasbot') {
      const targetChannel = interaction.options.getChannel('channel') || interaction.channel;
      const modal = new ModalBuilder()
        .setCustomId(`msgasbot_modal:${targetChannel.id}`)
        .setTitle('إرسال رسالة بحساب البوت');

      const msgInput = new TextInputBuilder()
        .setCustomId('msg_content')
        .setLabel('اكتب الرسالة التي سيبعثها البوت')
        .setStyle(TextInputStyle.Paragraph)
        .setPlaceholder('اكتب رسالتك هنا...')
        .setMaxLength(2000)
        .setRequired(true);

      modal.addComponents(new ActionRowBuilder().addComponents(msgInput));
      return await interaction.showModal(modal);
    }

    if (cmd === 'streak') {
      const targetUser = interaction.options.getUser('user') || interaction.user;
      const data = loadStreakData();
      if (!data.guilds[interaction.guild.id]) {
        data.guilds[interaction.guild.id] = { boardMessageId: null, users: {} };
      }
      const rec = ensureMemberStreakRecord(
        data.guilds[interaction.guild.id],
        targetUser.id,
        targetUser.username
      );
      saveStreakData(data);

      const level = calculateLevelFromXp(rec.xp || 0);
      const currentFloor = totalXpForLevel(level);
      const nextCeiling =
        level >= MAX_LEVEL ? totalXpForLevel(MAX_LEVEL) : totalXpForLevel(level + 1);
      const progressText =
        level >= MAX_LEVEL
          ? 'وصلت للحد الأقصى (لفل 100)!'
          : `${rec.xp || 0} / ${nextCeiling} XP (متبقي ${Math.max(0, nextCeiling - (rec.xp || 0))} XP للفل ${level + 1})`;

      const embed = new EmbedBuilder()
        .setTitle(`🔥 إحصائيات ${targetUser.username}`)
        .setColor(0xff6b00)
        .addFields(
          { name: 'الستريك الحالي', value: `🔥 **${rec.streak || 0}** يوم`, inline: true },
          { name: 'أعلى ستريك', value: `🏆 **${rec.bestStreak || 0}** يوم`, inline: true },
          { name: 'اللفل', value: `⚡ **${level}** / ${MAX_LEVEL}`, inline: true },
          { name: 'التقدم للفل التالي', value: progressText, inline: false },
          { name: 'إجمالي الرسائل', value: `💬 **${rec.messages || 0}**`, inline: true },
          { name: 'نقاط الخبرة (XP)', value: `✨ **${rec.xp || 0}** (بداية اللفل: ${currentFloor})`, inline: true }
        );

      return safeReply(interaction, { embeds: [embed] });
    }

    if (cmd === 'clear' && interaction.options.getSubcommand() === 'msgs') {
      const amount = interaction.options.getInteger('amount');
      if (
        !interaction.channel ||
        !interaction.channel.isTextBased() ||
        !interaction.channel.bulkDelete
      ) {
        return safeReply(interaction, {
          content: 'Cannot delete messages in this channel.',
          ephemeral: true,
        });
      }

      const deleted = await interaction.channel.bulkDelete(amount, true).catch(() => null);
      if (!deleted) {
        return safeReply(interaction, {
          content:
            'Failed to delete messages. Make sure I have **Manage Messages** permission and messages are under 14 days old.',
          ephemeral: true,
        });
      }

      return safeReply(interaction, {
        content: `Deleted **${deleted.size}** message(s).`,
        ephemeral: true,
      });
    }

    const giveawayCommands = [
      'gcreate',
      'gstart',
      'gdrop',
      'gend',
      'greroll',
      'gdelete',
      'glist',
      'giveaway',
    ];

    if (giveawayCommands.includes(cmd) && !hasEventCreatorRole(interaction)) {
      return safeReply(interaction, {
        content: 'You need the **Event Creators** role to use giveaway commands.',
        ephemeral: true,
      });
    }

    if (cmd === 'kick' || cmd === 'ban' || cmd === 'timeout') {
      const targetUser = interaction.options.getUser('user');
      const member = await interaction.guild.members.fetch(targetUser.id).catch(() => null);

      if (!member) {
        return safeReply(interaction, {
          content: 'Member not found in this server.',
          ephemeral: true,
        });
      }

      if (cmd === 'kick') {
        if (!member.kickable) {
          return safeReply(interaction, {
            content: 'Cannot kick this member due to role hierarchy or missing permissions.',
            ephemeral: true,
          });
        }
        await member.kick(`Kicked by ${interaction.user.tag}`);
        return safeReply(interaction, { content: `Kicked **${targetUser.tag}**.` });
      }

      if (cmd === 'ban') {
        if (!member.bannable) {
          return safeReply(interaction, {
            content: 'Cannot ban this member due to role hierarchy or missing permissions.',
            ephemeral: true,
          });
        }
        await member.ban({ reason: `Banned by ${interaction.user.tag}` });
        return safeReply(interaction, { content: `Banned **${targetUser.tag}**.` });
      }

      if (cmd === 'timeout') {
        const durationStr = interaction.options.getString('duration') || '10m';
        const durationMs = parseDuration(durationStr);
        if (!durationMs || durationMs < 1000) {
          return safeReply(interaction, {
            content: 'Invalid duration format. Try `10m`, `2h`, or `1d`.',
            ephemeral: true,
          });
        }
        if (!member.moderatable) {
          return safeReply(interaction, {
            content: 'Cannot timeout this member due to role hierarchy or missing permissions.',
            ephemeral: true,
          });
        }
        await member.timeout(durationMs, `Timed out by ${interaction.user.tag}`);
        return safeReply(interaction, {
          content: `Timed out **${targetUser.tag}** for **${durationStr}**.`,
        });
      }
    }

    if (cmd === 'gcreate') {
      const channel = interaction.options.getChannel('channel') || interaction.channel;
      if (!channel || !channel.isTextBased()) {
        return safeReply(interaction, { content: 'Invalid channel.', ephemeral: true });
      }

      const modal = new ModalBuilder()
        .setCustomId(`gcreate_modal:${channel.id}`)
        .setTitle('Create Giveaway');

      const durationInput = new TextInputBuilder()
        .setCustomId('duration')
        .setLabel('Duration (e.g. 10m, 2h, 1d)')
        .setStyle(TextInputStyle.Short)
        .setRequired(true);

      const winnersInput = new TextInputBuilder()
        .setCustomId('winners')
        .setLabel('Number of Winners')
        .setStyle(TextInputStyle.Short)
        .setValue('1')
        .setRequired(true);

      const prizeInput = new TextInputBuilder()
        .setCustomId('prize')
        .setLabel('Prize')
        .setStyle(TextInputStyle.Short)
        .setRequired(true);

      const emojiInput = new TextInputBuilder()
        .setCustomId('emoji')
        .setLabel('Emoji (optional, default 🎉)')
        .setStyle(TextInputStyle.Short)
        .setValue('🎉')
        .setRequired(false);

      modal.addComponents(
        new ActionRowBuilder().addComponents(durationInput),
        new ActionRowBuilder().addComponents(winnersInput),
        new ActionRowBuilder().addComponents(prizeInput),
        new ActionRowBuilder().addComponents(emojiInput)
      );

      return await interaction.showModal(modal);
    }

    if (cmd === 'gstart' || cmd === 'gdrop') {
      const timeRaw = interaction.options.getString('time');
      const winnersCount = interaction.options.getInteger('winners');
      const prize = interaction.options.getString('prize').trim();
      const channel = interaction.options.getChannel('channel') || interaction.channel;
      const emoji = interaction.options.getString('emoji') || '🎉';

      const durationMs = parseDuration(timeRaw);
      if (!durationMs || durationMs < 1000) {
        return safeReply(interaction, {
          content: 'Invalid duration. Use formats like `30s`, `10m`, `2h`, or `1d`.',
          ephemeral: true,
        });
      }

      if (!channel || !channel.isTextBased()) {
        return safeReply(interaction, { content: 'Invalid target channel.', ephemeral: true });
      }

      const record = await createGiveawayRecord({
        guild: interaction.guild,
        channel,
        hostId: interaction.user.id,
        durationMs,
        winnersCount,
        prize,
        emoji,
        isDrop: cmd === 'gdrop',
      });

      return safeReply(interaction, {
        content: `Giveaway started in <#${channel.id}>! ID: \`${record.id}\``,
        ephemeral: true,
      });
    }

    if (cmd === 'gend') {
      const id = interaction.options.getString('giveaway_id').trim();
      const res = await finishGiveaway(id, false);
      return safeReply(interaction, {
        content: res.ok ? `Ended giveaway \`${id}\`.` : res.message,
        ephemeral: true,
      });
    }

    if (cmd === 'greroll') {
      const id = interaction.options.getString('giveaway_id').trim();
      const res = await finishGiveaway(id, true);
      return safeReply(interaction, {
        content: res.ok ? `Rerolled giveaway \`${id}\`.` : res.message,
        ephemeral: true,
      });
    }

    if (cmd === 'gdelete') {
      const id = interaction.options.getString('giveaway_id').trim();
      const giveaways = loadGiveaways();
      const idx = giveaways.findIndex((g) => g.id === id);
      if (idx === -1) {
        return safeReply(interaction, { content: 'Giveaway not found.', ephemeral: true });
      }

      const g = giveaways[idx];
      if (activeTimers.has(id)) {
        clearTimeout(activeTimers.get(id));
        activeTimers.delete(id);
      }

      const ch = await interaction.guild.channels.fetch(g.channelId).catch(() => null);
      const msg = ch ? await ch.messages.fetch(g.messageId).catch(() => null) : null;
      if (msg) await msg.delete().catch(() => null);

      giveaways.splice(idx, 1);
      saveGiveaways(giveaways);

      return safeReply(interaction, { content: `Deleted giveaway \`${id}\`.`, ephemeral: true });
    }

    if (cmd === 'glist') {
      const giveaways = loadGiveaways().filter(
        (g) => g.guildId === interaction.guild.id && !g.ended
      );
      if (giveaways.length === 0) {
        return safeReply(interaction, {
          content: 'No active giveaways in this server.',
          ephemeral: true,
        });
      }

      const lines = giveaways.map(
        (g) =>
          `• **${g.prize}** — ID: \`${g.id}\` in <#${g.channelId}> (ends <t:${Math.floor(
            g.endTime / 1000
          )}:R>)`
      );
      return safeReply(interaction, { content: lines.join('\n'), ephemeral: true });
    }

    if (cmd === 'giveaway' && interaction.options.getSubcommand() === 'edit') {
      const id = interaction.options.getString('giveaway_id').trim();
      const newWinners = interaction.options.getInteger('winners');
      const newPrize = interaction.options.getString('prize');
      const addTimeRaw = interaction.options.getString('add_time');

      const giveaways = loadGiveaways();
      const g = giveaways.find((item) => item.id === id);
      if (!g) {
        return safeReply(interaction, { content: 'Giveaway not found.', ephemeral: true });
      }

      if (newWinners) g.winnersCount = newWinners;
      if (newPrize) g.prize = newPrize.trim();
      if (addTimeRaw) {
        const extraMs = parseDuration(addTimeRaw);
        if (!extraMs || extraMs < 1000) {
          return safeReply(interaction, { content: 'Invalid add_time format.', ephemeral: true });
        }
        g.endTime = Math.max(g.endTime, Date.now()) + extraMs;
        if (!g.ended) scheduleGiveaway(g);
      }

      saveGiveaways(giveaways);

      const ch = await interaction.guild.channels.fetch(g.channelId).catch(() => null);
      const msg = ch ? await ch.messages.fetch(g.messageId).catch(() => null) : null;
      if (msg && !g.ended) {
        await msg.edit({ embeds: [buildGiveawayEmbed(g, false)] }).catch(() => null);
      }

      return safeReply(interaction, { content: `Updated giveaway \`${id}\`.`, ephemeral: true });
    }
  } catch (err) {
    console.error('interactionCreate error:', err);
  }
});

client.login(process.env.DISCORD_TOKEN);
