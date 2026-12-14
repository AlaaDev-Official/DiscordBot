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
  REST,
  Routes,
} = require('discord.js');

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildMessageReactions,
    GatewayIntentBits.MessageContent,
  ],
});

const GIVEAWAYS_FILE = path.join(__dirname, 'giveaways.json');
const TICKETS_FILE = path.join(__dirname, 'tickets.json');
const TICKET_PANEL_CHANNEL_NAME = '🎫・𝐓𝐢𝐜𝐤𝐞𝐭・🎫';
const TICKETS_CONTAINER_NAME = '╭・🎫・『 𝐓𝐈𝐂𝐊𝐄𝐓𝐒 』';
const EVENT_ROLE_NAME = 'event creators';
const STAFF_ROLE_NAME = 'staff';
const activeTimers = new Map();

// Prevent unexpected errors from crashing the bot process
process.on('unhandledRejection', (err) => {
  console.error('Unhandled Promise Rejection:', err);
});

process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err);
});

const PORT = process.env.PORT || 3000;
http
  .createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('AlaaDev Bot is alive!');
  })
  .listen(PORT, () => {
    console.log(`Health check server listening on port ${PORT}`);
  });

// Check if member has the "Event Creators" role (case-insensitive) or Administrator
function hasEventCreatorRole(interaction) {
  if (!interaction.member || !interaction.member.roles) return false;
  if (interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) return true;
  return interaction.member.roles.cache.some(
    (role) => role.name.trim().toLowerCase() === EVENT_ROLE_NAME
  );
}

// Check if member has "Staff" role or higher in role hierarchy (or Administrator)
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

// Load & save giveaways to local JSON file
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
  fs.writeFileSync(GIVEAWAYS_FILE, JSON.stringify(list, null, 2), 'utf8');
}

// Load & save tickets state to local JSON file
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
  fs.writeFileSync(TICKETS_FILE, JSON.stringify(data, null, 2), 'utf8');
}

// Ensure the ticket panel message exists in "🎫・𝐓𝐢𝐜𝐤𝐞𝐭・🎫" without duplicating it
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

    // 1. Check saved panel message ID
    const existingMsgId = ticketsData.panels[guild.id];
    if (existingMsgId) {
      const existingMsg = await targetChannel.messages.fetch(existingMsgId).catch(() => null);
      if (existingMsg) continue;
    }

    // 2. Fallback check in recent messages to avoid duplicate panels even if panels map was reset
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

// Find or create the category/container for tickets ("╭・🎫・『 𝐓𝐈𝐂𝐊𝐄𝐓𝐒 』")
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
    .catch(() => null);
}

// Parse duration (s, m, h, d, or plain number in minutes) into milliseconds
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

  const users = await reaction.users.fetch();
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

    if (channel) {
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
  const delay = Math.max(0, g.endTime - Date.now());
  const timer = setTimeout(() => {
    finishGiveaway(g.id, false);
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
    await sentMsg.edit({ embeds: [buildGiveawayEmbed(record, false)] });
    await sentMsg.react('🎉').catch(() => null);
  });

  record.messageId = sentMsg.id;
  const giveaways = loadGiveaways();
  giveaways.push(record);
  saveGiveaways(giveaways);
  scheduleGiveaway(record);

  return record;
}

// Slash commands definition
const commands = [
  new SlashCommandBuilder()
    .setName('ping')
    .setDescription('Check bot latency and API ping'),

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

  // Send ticket panel only if missing in "🎫・𝐓𝐢𝐜𝐤𝐞𝐭・🎫"
  await ensureTicketPanels();

  // Resume active giveaways after restart
  const giveaways = loadGiveaways();
  for (const g of giveaways) {
    if (!g.ended) {
      if (g.endTime <= Date.now()) {
        finishGiveaway(g.id, false);
      } else {
        scheduleGiveaway(g);
      }
    }
  }
});

// Message replies & auto-ban + delete in #لا-ترسل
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
      await message.channel.send(
        `Deleted message from **${message.author.tag}**, but cannot ban due to role hierarchy or permissions.`
      );
      return;
    }

    try {
      await member.ban({ reason: 'Sent a message in #لا-ترسل' });
    } catch (err) {
      console.error('Auto-ban error:', err);
    }
    return;
  }

  if (message.content === 'السلام عليكم ورحمة الله وبركاته') {
    message.reply("Peace be upon you and Allah's mercy and blessings.");
  }
  if (message.content === 'هلا') {
    message.reply('Hello! How can I help you?');
  }
});

// Buttons, modals, and slash command handler
client.on('interactionCreate', async (interaction) => {
  if (interaction.isButton() && interaction.guild) {
    if (interaction.customId === 'ticket_open') {
      const ticketsData = loadTicketsData();
      const existingChannelId = ticketsData.openTickets[interaction.user.id];

      if (existingChannelId) {
        const existingCh = await interaction.guild.channels
          .fetch(existingChannelId)
          .catch(() => null);
        if (existingCh) {
          return interaction.reply({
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
        .catch(() => null);

      if (!ticketChannel) {
        return interaction.reply({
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

      await ticketChannel.send({
        content: staffRole
          ? `<@${interaction.user.id}> <@&${staffRole.id}>`
          : `<@${interaction.user.id}>`,
        embeds: [welcomeEmbed],
        components: [row],
      });

      return interaction.reply({
        content: `Your ticket has been created: <#${ticketChannel.id}>`,
        ephemeral: true,
      });
    }

    if (interaction.customId === 'ticket_close') {
      const member =
        interaction.member ||
        (await interaction.guild.members.fetch(interaction.user.id).catch(() => null));

      if (!canCloseTicket(member, interaction.guild)) {
        return interaction.reply({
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

      await interaction.reply('Closing this ticket in 3 seconds...');
      setTimeout(() => {
        interaction.channel.delete().catch(() => null);
      }, 3000);
      return;
    }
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

  if (interaction.isModalSubmit() && interaction.customId.startsWith('gcreate_modal:')) {
    if (!hasEventCreatorRole(interaction)) {
      return interaction.reply({
        content: 'You need the **Event Creators** role to use giveaway commands.',
        ephemeral: true,
      });
    }

    const channelId = interaction.customId.split(':')[1];
    const channel = await interaction.guild.channels.fetch(channelId).catch(() => null);

    if (!channel || !channel.isTextBased()) {
      return interaction.reply({ content: 'Invalid target channel.', ephemeral: true });
    }

    const durationRaw = interaction.fields.getTextInputValue('duration');
    const winnersRaw = interaction.fields.getTextInputValue('winners');
    const prize = interaction.fields.getTextInputValue('prize').trim();
    const emoji = interaction.fields.getTextInputValue('emoji').trim() || '🎉';

    const durationMs = parseDuration(durationRaw);
    const winnersCount = parseInt(winnersRaw, 10);

    if (!durationMs || durationMs < 1000) {
      return interaction.reply({
        content: 'Invalid duration. Use formats like `30s`, `10m`, `2h`, or `1d`.',
        ephemeral: true,
      });
    }

    if (!winnersCount || winnersCount < 1) {
      return interaction.reply({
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

    return interaction.reply({
      content: `Giveaway created in <#${channel.id}>! ID: \`${record.id}\``,
      ephemeral: true,
    });
  }

  if (!interaction.isChatInputCommand() || !interaction.guild) return;

  const cmd = interaction.commandName;

  if (cmd === 'ping') {
    const sent = await interaction.reply({ content: 'Pinging...', withResponse: true });
    const sentTimestamp =
      sent.resource?.message?.createdTimestamp || sent.createdTimestamp || Date.now();
    const roundtrip = Math.max(0, sentTimestamp - interaction.createdTimestamp);
    const apiPing = Math.round(client.ws.ping);
    return interaction.editReply(
      `Pong! Latency is **${roundtrip}ms** | API Ping is **${apiPing}ms**.`
    );
  }

  if (cmd === 'clear' && interaction.options.getSubcommand() === 'msgs') {
    const amount = interaction.options.getInteger('amount');
    if (
      !interaction.channel ||
      !interaction.channel.isTextBased() ||
      !interaction.channel.bulkDelete
    ) {
      return interaction.reply({
        content: 'Cannot delete messages in this channel.',
        ephemeral: true,
      });
    }

    const deleted = await interaction.channel.bulkDelete(amount, true).catch(() => null);
    if (!deleted) {
      return interaction.reply({
        content:
          'Failed to delete messages. Make sure I have **Manage Messages** permission and messages are under 14 days old.',
        ephemeral: true,
      });
    }

    return interaction.reply({
      content: `Deleted **${deleted.size}** message(s).`,
      ephemeral: true,
    });
  }

  if (giveawayCommands.includes(cmd) && !hasEventCreatorRole(interaction)) {
    return interaction.reply({
      content: 'You need the **Event Creators** role to use giveaway commands.',
      ephemeral: true,
    });
  }

  // Moderation commands
  if (cmd === 'kick' || cmd === 'ban' || cmd === 'timeout') {
    const targetUser = interaction.options.getUser('user');
    const member = await interaction.guild.members.fetch(targetUser.id).catch(() => null);

    if (!member) {
      return interaction.reply({ content: 'Member not found in this server.', ephemeral: true });
    }

    if (cmd === 'kick') {
      if (!member.kickable) {
        return interaction.reply({ content: 'I cannot kick this member.', ephemeral: true });
      }
      await member.kick();
      return interaction.reply(`Kicked **${targetUser.tag}**.`);
    }

    if (cmd === 'ban') {
      if (!member.bannable) {
        return interaction.reply({ content: 'I cannot ban this member.', ephemeral: true });
      }
      await member.ban();
      return interaction.reply(`Banned **${targetUser.tag}**.`);
    }

    if (cmd === 'timeout') {
      if (!member.moderatable) {
        return interaction.reply({ content: 'I cannot timeout this member.', ephemeral: true });
      }

      const durationInput = interaction.options.getString('duration');
      const durationMs = parseDuration(durationInput);

      if (!durationMs) {
        return interaction.reply({
          content:
            'Invalid duration format. Try something like `10m`, `2h`, `1d`, or `30 minutes`.',
          ephemeral: true,
        });
      }

      const maxTimeoutMs = 28 * 24 * 60 * 60 * 1000;
      if (durationMs < 1000 || durationMs > maxTimeoutMs) {
        return interaction.reply({
          content: 'Duration must be between 1 second and 28 days.',
          ephemeral: true,
        });
      }

      await member.timeout(durationMs);
      const label = durationInput ? durationInput.trim() : '10m';
      return interaction.reply(`Timed out **${targetUser.tag}** for **${label}**.`);
    }
  }

  if (cmd === 'gcreate') {
    const channel = interaction.options.getChannel('channel') || interaction.channel;
    const modal = new ModalBuilder()
      .setCustomId(`gcreate_modal:${channel.id}`)
      .setTitle('Create Giveaway');

    const durationInput = new TextInputBuilder()
      .setCustomId('duration')
      .setLabel('Duration (e.g. 30s, 10m, 2h, 1d)')
      .setStyle(TextInputStyle.Short)
      .setRequired(true);

    const winnersInput = new TextInputBuilder()
      .setCustomId('winners')
      .setLabel('Winner Count')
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
      .setLabel('Emoji (optional, default: 🎉)')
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

  if (cmd === 'gstart' || cmd === 'gdrop') {
    const isDrop = cmd === 'gdrop';
    const timeStr = interaction.options.getString('time');
    const winnersCount = interaction.options.getInteger('winners');
    const prize = interaction.options.getString('prize').trim();
    const channel = interaction.options.getChannel('channel') || interaction.channel;
    const emoji = interaction.options.getString('emoji') || '🎉';

    const durationMs = parseDuration(timeStr);
    if (!durationMs || durationMs < 1000) {
      return interaction.reply({
        content: 'Invalid duration. Use units like `s`, `m`, `h`, or `d` (e.g. `10m`, `2h`, `1d`).',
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
      isDrop,
    });

    return interaction.reply({
      content: `${isDrop ? 'Drop' : 'Giveaway'} started in <#${channel.id}>! ID: \`${record.id}\``,
      ephemeral: true,
    });
  }

  if (cmd === 'gend') {
    const id = interaction.options.getString('giveaway_id').trim();
    const giveaways = loadGiveaways();
    const g = giveaways.find((item) => item.id === id && item.guildId === interaction.guild.id);

    if (!g) {
      return interaction.reply({ content: 'Giveaway not found in this server.', ephemeral: true });
    }
    if (g.ended) {
      return interaction.reply({ content: 'This giveaway has already ended.', ephemeral: true });
    }

    await finishGiveaway(id, false);
    return interaction.reply({ content: `Ended giveaway \`${id}\`.`, ephemeral: true });
  }

  if (cmd === 'greroll') {
    const id = interaction.options.getString('giveaway_id').trim();
    const giveaways = loadGiveaways();
    const g = giveaways.find((item) => item.id === id && item.guildId === interaction.guild.id);

    if (!g) {
      return interaction.reply({ content: 'Giveaway not found in this server.', ephemeral: true });
    }
    if (!g.ended) {
      return interaction.reply({
        content: 'Giveaway is still running. End it first or use /gend.',
        ephemeral: true,
      });
    }

    const res = await finishGiveaway(id, true);
    if (!res.ok) {
      return interaction.reply({ content: res.message, ephemeral: true });
    }
    return interaction.reply({ content: `Rerolled giveaway \`${id}\`.`, ephemeral: true });
  }

  if (cmd === 'gdelete') {
    const id = interaction.options.getString('giveaway_id').trim();
    const giveaways = loadGiveaways();
    const idx = giveaways.findIndex(
      (item) => item.id === id && item.guildId === interaction.guild.id
    );

    if (idx === -1) {
      return interaction.reply({ content: 'Giveaway not found in this server.', ephemeral: true });
    }

    const removed = giveaways[idx];
    if (activeTimers.has(id)) {
      clearTimeout(activeTimers.get(id));
      activeTimers.delete(id);
    }

    const channel = await interaction.guild.channels
      .fetch(removed.channelId)
      .catch(() => null);
    if (channel && removed.messageId) {
      const msg = await channel.messages.fetch(removed.messageId).catch(() => null);
      if (msg) await msg.delete().catch(() => null);
    }

    giveaways.splice(idx, 1);
    saveGiveaways(giveaways);

    return interaction.reply({ content: `Deleted giveaway \`${id}\`.`, ephemeral: true });
  }

  if (cmd === 'glist') {
    const giveaways = loadGiveaways().filter(
      (item) => item.guildId === interaction.guild.id && !item.ended
    );

    if (giveaways.length === 0) {
      return interaction.reply({
        content: 'No active giveaways running in this server.',
        ephemeral: true,
      });
    }

    const lines = giveaways.map(
      (g) =>
        `• **${g.prize}** (\`${g.id}\`) in <#${g.channelId}> — ends <t:${Math.floor(
          g.endTime / 1000
        )}:R>`
    );

    return interaction.reply({
      content: `**Active Giveaways:**\n${lines.join('\n')}`,
      ephemeral: true,
    });
  }

  if (cmd === 'giveaway' && interaction.options.getSubcommand() === 'edit') {
    const id = interaction.options.getString('giveaway_id').trim();
    const newWinners = interaction.options.getInteger('winners');
    const newPrize = interaction.options.getString('prize');
    const addTimeStr = interaction.options.getString('add_time');

    const giveaways = loadGiveaways();
    const g = giveaways.find((item) => item.id === id && item.guildId === interaction.guild.id);

    if (!g) {
      return interaction.reply({ content: 'Giveaway not found in this server.', ephemeral: true });
    }
    if (g.ended) {
      return interaction.reply({
        content: 'Cannot edit an already ended giveaway.',
        ephemeral: true,
      });
    }

    if (newWinners) g.winnersCount = newWinners;
    if (newPrize && newPrize.trim()) g.prize = newPrize.trim();
    if (addTimeStr) {
      const extraMs = parseDuration(addTimeStr);
      if (!extraMs || extraMs < 1000) {
        return interaction.reply({
          content: 'Invalid add_time format (use e.g. 10m, 1h).',
          ephemeral: true,
        });
      }
      g.endTime += extraMs;
      scheduleGiveaway(g);
    }

    saveGiveaways(giveaways);

    const channel = await interaction.guild.channels.fetch(g.channelId).catch(() => null);
    const msg = channel ? await channel.messages.fetch(g.messageId).catch(() => null) : null;
    if (msg) {
      await msg
        .edit({ embeds: [buildGiveawayEmbed(g, false)] })
        .catch(() => null);
    }

    return interaction.reply({ content: `Updated giveaway \`${id}\`.`, ephemeral: true });
  }
});

client.login(process.env.DISCORD_TOKEN);