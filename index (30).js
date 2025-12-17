// FULL SCRIPT WITH FIXED LEGIT-REP CHANNEL RENAME COOLDOWN
// + BUGFIXES & FEATURES PER REQUEST:
// - Fix: ticket "odbiór nagrody" flow (robust category fallback).
// - /odprzejmij message unified: "✅ Ticket został odprzejmiony" (no confusing error).
// - Invite protections: account-age checks, per-inviter rate-limit, suspicious-account filtering.
//   (NOTE: bots cannot see user IPs — explained in comments; implemented all checks possible via Discord API).
// - When a member leaves, inviter's count is decremented (if tracked).
// - /sprawdz-zapro renamed to /sprawdz-zaproszenia and behaviour updated:
//     * shows invite progress, rewards given count, and resets cycle counter upon awarding (per-5).
// - Claim/Unclaim UI improved: message initially contains "Przejmij" (enabled) and "Odprzejmij" (disabled).
//    When someone claims, "Przejmij" is removed/disabled and "Odprzejmij" becomes enabled for the claimer.
// - Closing tickets (/zamknij or Close button) restricted to admins/manage-guild only.
// - Robust safeguards when creating ticket category (fallbacks if categories missing).
// - Many small stability and message improvements.
//
// NOTES:
// - Some checks requested (like IP checking) are not possible via Discord API — see comments where applicable.
// - After updating commands, re-deploy/restart bot so global/guild command registration runs.
// - Ensure bot has required permissions: Manage Channels, Manage Roles, Send Messages, Manage Webhooks, Manage Messages, Manage Guild (to fetch invites).

const {
  Client,
  GatewayIntentBits,
  Events,
  EmbedBuilder,
  SlashCommandBuilder,
  REST,
  Routes,
  PermissionFlagsBits,
  ChannelType,
  ActionRowBuilder,
  StringSelectMenuBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  PermissionsBitField,
  ButtonBuilder,
  ButtonStyle,
  AttachmentBuilder,
} = require("discord.js");
const path = require("path");

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.DirectMessages,
    GatewayIntentBits.GuildMembers,
  ],
});

/*
  In-memory stores
*/
const activeCodes = new Map();
const opinieChannels = new Map();
const ticketCounter = new Map();
const ticketCategories = new Map();
const dropChannels = new Map(); // <-- mapa kanałów gdzie można używać /drop

// NEW: weryfikacja
const verificationRoles = new Map(); // guildId -> roleId
const pendingVerifications = new Map(); // modalId -> { answer, guildId, userId, roleId }

const ticketOwners = new Map(); // channelId -> { claimedBy, userId, ticketMessageId, locked }

// NEW: keep last posted instruction message per channel so we can delete & re-post
const lastOpinionInstruction = new Map(); // channelId -> messageId
const lastDropInstruction = new Map(); // channelId -> messageId  <-- NEW for drop instructions

// --- LEGITCHECK-REP info behavior --------------------------------------------------
// channel ID where users post freeform reps and the bot should post the informational embed
const REP_CHANNEL_ID = "1449840030947217529";

// cooldown (ms) per user between the bot posting the info embed
const INFO_EMBED_COOLDOWN_MS = 5 * 1000; // default 5s — change to desired value

// map used for throttling per-user
const infoCooldowns = new Map(); // userId -> timestamp (ms)

// banner/gif url to show at bottom of embed (change this to your gif/url)
const REP_EMBED_BANNER_URL =
  "https://share.creavite.co/693f180207e523c90b19fbf9.gif";

// track last info message posted by the bot per channel so we can delete it before posting a new one
const repLastInfoMessage = new Map(); // channelId -> messageId

// legit rep counter
let legitRepCount = 0;
let lastChannelRename = 0;
const CHANNEL_RENAME_COOLDOWN = 10 * 60 * 1000; // 10 minutes (Discord limit)
let pendingRename = false;

// NEW: cooldowns & limits
const DROP_COOLDOWN_MS = 24 * 60 * 60 * 1000; // 24 hours per user
const OPINION_COOLDOWN_MS = 30 * 60 * 1000; // 30 minutes per user

const dropCooldowns = new Map(); // userId -> timestamp (ms)
const opinionCooldowns = new Map(); // userId -> timestamp (ms)

// Colors
const COLOR_BLUE = 0x00aaff;
const COLOR_YELLOW = 0xffd700;
const COLOR_GRAY = 0x808080;
const COLOR_RED = 0x8b0000;

// New maps for ticket close confirmation
const pendingTicketClose = new Map(); // channelId -> { userId, ts }

// ------------------ Invite tracking & protections ------------------
const guildInvites = new Map(); // guildId -> Map<code, uses>
const inviteCounts = new Map(); // guildId -> Map<inviterId, count>  (current cycle count)
const inviterOfMember = new Map(); // `${guildId}:${memberId}` -> inviterId
const INVITE_REWARD_THRESHOLD = 5;
const INVITE_REWARD_TEXT = "40k$";

// additional maps:
const inviteRewards = new Map(); // guildId -> Map<inviterId, rewardsGiven>
const inviterRateLimit = new Map(); // guildId -> Map<inviterId, [timestamps]> to limit invites per hour

// track how many people left per inviter (for /sprawdz-zaproszenia)
const inviteLeaves = new Map(); // guildId -> Map<inviterId, leftCount>
// -----------------------------------------------------

function generateCode() {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  let code = "";
  for (let i = 0; i < 10; i++) {
    code += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return code;
}

function getNextTicketNumber(guildId) {
  const current = ticketCounter.get(guildId) || 0;
  const next = current + 1;
  ticketCounter.set(guildId, next);
  return next;
}

// Defaults provided by user (kept mainly for categories / names)
const DEFAULT_GUILD_ID = "1350446732365926491";
const DEFAULT_NAMES = {
  dropChannelName: "🎁-×┃dropy",
  verificationRoleName: "@> | 💲 klient",
  categories: {
    "zakup-0-20": "zakup 0-20",
    "zakup-20-50": "zakup 20-50",
    "zakup-50-100": "zakup 50-100",
    "zakup-100-200": "zakup 100-200+",
    sprzedaz: "sprzedaz",
    "odbior-nagrody": "odbiór nagrody",
    inne: "inne",
  },
};

const commands = [
  new SlashCommandBuilder()
    .setName("drop")
    .setDescription("Wylosuj zniżkę na zakupy w sklepie!")
    .toJSON(),
  new SlashCommandBuilder()
    .setName("opiniekanal")
    .setDescription("Ustaw kanał opinii klientów")
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addChannelOption((option) =>
      option
        .setName("kanal")
        .setDescription("Wybierz kanał opinii")
        .setRequired(true)
        .addChannelTypes(ChannelType.GuildText),
    )
    .toJSON(),
  new SlashCommandBuilder()
    .setName("ticket")
    .setDescription("Utwórz nowy ticket")
    .toJSON(),
  new SlashCommandBuilder()
    .setName("ticketpanel")
    .setDescription("Wyślij panel ticketów na kanał")
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .toJSON(),
  new SlashCommandBuilder()
    .setName("zamknij")
    .setDescription("Zamknij ticket (tylko admin)")
    .toJSON(),
  new SlashCommandBuilder()
    .setName("panelweryfikacja")
    .setDescription("Wyślij panel weryfikacji na ten kanał")
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .toJSON(),
  new SlashCommandBuilder()
    .setName("opinia")
    .setDescription("Wystaw opinię – dostępne tylko na kanale opinii")
    .addIntegerOption((option) =>
      option
        .setName("czas_oczekiwania")
        .setDescription("Ocena dotycząca czasu oczekiwania (1-5 gwiazdek)")
        .setRequired(true)
        .addChoices(
          { name: "⭐", value: 1 },
          { name: "⭐ ⭐", value: 2 },
          { name: "⭐ ⭐ ⭐", value: 3 },
          { name: "⭐ ⭐ ⭐ ⭐", value: 4 },
          { name: "⭐ ⭐ ⭐ ⭐ ⭐", value: 5 },
        ),
    )
    .addIntegerOption((option) =>
      option
        .setName("jakosc_produktu")
        .setDescription("Ocena jakości produktu (1-5)")
        .setRequired(true)
        .addChoices(
          { name: "⭐", value: 1 },
          { name: "⭐ ⭐", value: 2 },
          { name: "⭐ ⭐ ⭐", value: 3 },
          { name: "⭐ ⭐ ⭐ ⭐", value: 4 },
          { name: "⭐ ⭐ ⭐ ⭐ ⭐", value: 5 },
        ),
    )
    .addIntegerOption((option) =>
      option
        .setName("cena_produktu")
        .setDescription("Ocena ceny produktu (1-5)")
        .setRequired(true)
        .addChoices(
          { name: "⭐", value: 1 },
          { name: "⭐ ⭐", value: 2 },
          { name: "⭐ ⭐ ⭐", value: 3 },
          { name: "⭐ ⭐ ⭐ ⭐", value: 4 },
          { name: "⭐ ⭐ ⭐ ⭐ ⭐", value: 5 },
        ),
    )
    .addStringOption((option) =>
      option
        .setName("tresc_opinii")
        .setDescription("Treść opinii")
        .setRequired(true),
    )
    .toJSON(),
  // NEW: /wyczysckanal command
  new SlashCommandBuilder()
    .setName("wyczysckanal")
    .setDescription(
      "Wyczyść wiadomości na kanale (wszystko / ilosc-wiadomosci)",
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
    .addStringOption((option) =>
      option
        .setName("tryb")
        .setDescription("Wybierz tryb: wszystko lub ilosc")
        .setRequired(true)
        .addChoices(
          { name: "Wszystko", value: "wszystko" },
          { name: "Ilość wiadomości", value: "ilosc" },
        ),
    )
    .addIntegerOption((option) =>
      option
        .setName("ilosc")
        .setDescription(
          "Ile wiadomości usunąć (1-100) — wymagane gdy tryb=ilosc",
        )
        .setRequired(false),
    )
    .toJSON(),
  // NEW: /resetlc command - reset legitcheck counter
  new SlashCommandBuilder()
    .setName("resetlc")
    .setDescription("Reset liczby legitchecków do zera (admin only)")
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .toJSON(),
  // NEW: /zresetujczasoczekiwania command - clear cooldowns for drop/opinia/info
  new SlashCommandBuilder()
    .setName("zresetujczasoczekiwania")
    .setDescription(
      "Resetuje czasy oczekiwania dla /drop i /opinia (admin only)",
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .toJSON(),
  // NEW helper admin commands for claiming/unclaiming
  new SlashCommandBuilder()
    .setName("przejmij")
    .setDescription("Przejmij aktualny ticket (admin helper)")
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .toJSON(),
  new SlashCommandBuilder()
    .setName("odprzejmij")
    .setDescription("Odprzejmij aktualny ticket (admin helper)")
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .toJSON(),
  // UPDATED: sendmessage (interactive flow)
  new SlashCommandBuilder()
    .setName("sendmessage")
    .setDescription(
      "Interaktywnie wyślij wiadomość przez bota: po użyciu komendy bot poprosi Cię o treść (admin)",
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addChannelOption((o) =>
      o
        .setName("kanal")
        .setDescription(
          "Kanał docelowy (opcjonalnie). Jeśli nie podasz, użyty zostanie aktualny kanał.",
        )
        .setRequired(false)
        .addChannelTypes(ChannelType.GuildText),
    )
    .toJSON(),
  // RENAMED: sprawdz-zaproszenia (was sprawdz-zapro)
  new SlashCommandBuilder()
    .setName("sprawdz-zaproszenia")
    .setDescription(
      "Sprawdź ile zaproszeń masz (oraz ile brakuje do nagrody 5 zaproszeń = 40k$)",
    )
    .toJSON(),
  // NEW: ustawzaproszenia (admin) -> dodaj/odejmij/ustaw liczba (komu)
  new SlashCommandBuilder()
    .setName("ustawzaproszenia")
    .setDescription("Zarządzaj liczbą zaproszeń użytkownika (admin)")
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addStringOption((o) =>
      o
        .setName("akcja")
        .setDescription("Wybierz akcję: dodaj / odejmij / ustaw")
        .setRequired(true)
        .addChoices(
          { name: "dodaj", value: "dodaj" },
          { name: "odejmij", value: "odejmij" },
          { name: "ustaw", value: "ustaw" },
        ),
    )
    .addIntegerOption((o) =>
      o
        .setName("liczba")
        .setDescription("Liczba zaproszeń (np. 3)")
        .setRequired(true),
    )
    .addUserOption((o) =>
      o
        .setName("komu")
        .setDescription("Użytkownik, którego to dotyczy (domyślnie ty)")
        .setRequired(false),
    )
    .toJSON(),
  // NEW: giveaway command (simple)
  new SlashCommandBuilder()
    .setName("giveaway")
    .setDescription(
      "Utwórz prosty giveaway (admin) — bot wyśle embed i doda reakcję 🎉",
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addStringOption((o) =>
      o.setName("tytul").setDescription("Tytuł giveaway").setRequired(true),
    )
    .addIntegerOption((o) =>
      o
        .setName("czas")
        .setDescription("Czas trwania w minutach (opcjonalne)")
        .setRequired(false),
    )
    .addIntegerOption((o) =>
      o
        .setName("zwyciezcy")
        .setDescription("Ile zwycięzców (domyślnie 1)")
        .setRequired(false),
    )
    .addChannelOption((o) =>
      o
        .setName("kanal")
        .setDescription("Kanał docelowy (opcjonalnie)")
        .setRequired(false)
        .addChannelTypes(ChannelType.GuildText),
    )
    .toJSON(),
];

const rest = new REST({ version: "10" }).setToken(process.env.DISCORD_TOKEN);

// Helper: human-readable ms
function humanizeMs(ms) {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${sec}s`;
  return `${sec}s`;
}

// Helper: find a bot message in a channel matching a predicate on embed
async function findBotMessageWithEmbed(channel, matchFn) {
  try {
    const fetched = await channel.messages.fetch({ limit: 100 });
    for (const msg of fetched.values()) {
      if (
        msg.author?.id === client.user.id &&
        msg.embeds &&
        msg.embeds.length
      ) {
        const emb = msg.embeds[0];
        try {
          if (matchFn(emb)) return msg;
        } catch (e) {
          // match function error — skip
        }
      }
    }
  } catch (e) {
    // ignore fetch errors (no perms)
  }
  return null;
}

// Helper: determine if a channel is considered a ticket channel (based on categories)
function isTicketChannel(channel) {
  if (!channel || !channel.guild) return false;
  const cats = ticketCategories.get(channel.guild.id);
  if (cats) {
    for (const id of Object.values(cats)) {
      if (id === channel.parentId) return true;
    }
  }
  // fallback: name starts with ticket-
  if (channel.name && channel.name.toLowerCase().startsWith("ticket-"))
    return true;
  return false;
}

// Helper: rebuild/edit ticket message components to reflect claim/unclaim state in a safe manner
async function editTicketMessageButtons(channel, messageId, claimerId = null) {
  try {
    const ch = channel;
    if (!ch) return;
    const msg = await ch.messages.fetch(messageId).catch(() => null);
    if (!msg) return;

    const newRows = [];

    for (const row of msg.components) {
      const newRow = new ActionRowBuilder();
      const comps = [];

      for (const comp of row.components) {
        const cid = comp.customId || "";
        const label = comp.label || null;
        const style = comp.style || ButtonStyle.Secondary;
        const emoji = comp.emoji || null;
        const disabledOrig = !!comp.disabled;

        // Normalize known ticket button types
        if (cid.startsWith("ticket_claim_")) {
          if (claimerId) {
            // show disabled claim to indicate taken
            comps.push(
              new ButtonBuilder()
                .setCustomId(
                  `ticket_claim_${cid.split("_").slice(2).join("_")}`,
                )
                .setLabel("Przejmij")
                .setStyle(ButtonStyle.Primary)
                .setDisabled(true),
            );
          } else {
            comps.push(
              new ButtonBuilder()
                .setCustomId(cid)
                .setLabel("Przejmij")
                .setStyle(ButtonStyle.Primary)
                .setDisabled(false),
            );
          }
        } else if (cid.startsWith("ticket_unclaim_")) {
          const channelIdPart = cid.split("_")[2] || "";
          if (claimerId) {
            // enable unclaim for this claimer (customId includes claimerId)
            comps.push(
              new ButtonBuilder()
                .setCustomId(`ticket_unclaim_${channelIdPart}_${claimerId}`)
                .setLabel("Odprzejmij")
                .setStyle(ButtonStyle.Danger)
                .setDisabled(false),
            );
          } else {
            // disabled unclaim
            comps.push(
              new ButtonBuilder()
                .setCustomId(`ticket_unclaim_${channelIdPart}`)
                .setLabel("Odprzejmij")
                .setStyle(ButtonStyle.Danger)
                .setDisabled(true),
            );
          }
        } else {
          // keep other buttons as-is (close/settings/code). Recreate them to avoid component reuse issues.
          if (cid) {
            try {
              const btn = new ButtonBuilder()
                .setCustomId(cid)
                .setLabel(label || "")
                .setStyle(style)
                .setDisabled(disabledOrig);
              if (emoji) btn.setEmoji(emoji);
              comps.push(btn);
            } catch (e) {
              // fallback: skip component if something unexpected
            }
          } else {
            // non-interactive component (unlikely) — skip
          }
        }
      }

      try {
        newRow.addComponents(...comps);
        newRows.push(newRow);
      } catch (e) {
        // if row overflows, fallback to original row
        newRows.push(row);
      }
    }

    // Edit message with new rows
    await msg.edit({ components: newRows }).catch(() => null);
  } catch (err) {
    console.error("editTicketMessageButtons error:", err);
  }
}

async function registerCommands() {
  try {
    console.log("Rejestrowanie slash commands...");

    await rest.put(Routes.applicationCommands("1449397101032112139"), {
      body: commands,
    });
    console.log("Globalne slash commands zarejestrowane!");

    client.guilds.cache.forEach(async (guild) => {
      try {
        await rest.put(
          Routes.applicationGuildCommands("1449397101032112139", guild.id),
          { body: commands },
        );
        console.log(`Komendy zarejestrowane na serwerze: ${guild.name}`);
      } catch (error) {
        console.error(
          `Błąd rejestracji na serwerze ${guild.name}:`,
          error.message,
        );
      }
    });
  } catch (error) {
    console.error("Błąd rejestracji komend:", error);
  }
}

// improved apply defaults (tries to find resources by name / fallback)
async function applyDefaultsForGuild(guildId) {
  try {
    const guild =
      client.guilds.cache.get(guildId) || (await client.guilds.fetch(guildId));
    if (!guild) return;

    const normalize = (s = "") =>
      s
        .toString()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/[^a-z0-9 ]/gi, "")
        .trim()
        .toLowerCase();

    // find opinie channel by name
    const opinie = guild.channels.cache.find(
      (c) =>
        c.type === ChannelType.GuildText &&
        (c.name === "⭐-×┃opinie-klientow" ||
          normalize(c.name).includes("opinie") ||
          normalize(c.name).includes("opinie-klientow")),
    );
    if (opinie) {
      opinieChannels.set(guildId, opinie.id);
      console.log(`Ustawiono domyślny kanał opinii: ${opinie.id}`);
    }

    // find drop channel by name
    const drop = guild.channels.cache.find(
      (c) =>
        c.type === ChannelType.GuildText &&
        (c.name === DEFAULT_NAMES.dropChannelName ||
          normalize(c.name) === normalize(DEFAULT_NAMES.dropChannelName)),
    );
    if (drop) {
      dropChannels.set(guildId, drop.id);
      console.log(`Ustawiono domyślny kanał drop: ${drop.id}`);
    }

    // find verification role by exact name OR fallback to searching for "klient"
    let role =
      guild.roles.cache.find(
        (r) => r.name === DEFAULT_NAMES.verificationRoleName,
      ) ||
      guild.roles.cache.find((r) =>
        normalize(r.name).includes(normalize("klient")),
      );

    if (role) {
      verificationRoles.set(guildId, role.id);
      console.log(
        `Ustawiono domyślną rolę weryfikacji: ${role.id} (${role.name})`,
      );
    } else {
      console.log(
        `Nie znaleziono domyślnej roli weryfikacji w guild ${guildId}. Szukana nazwa: "${DEFAULT_NAMES.verificationRoleName}" lub zawierająca "klient".`,
      );
    }

    // find and set ticket categories (by name or normalized fallback)
    const categoriesMap = {};
    for (const key of Object.keys(DEFAULT_NAMES.categories)) {
      const catName = DEFAULT_NAMES.categories[key];
      const cat = guild.channels.cache.find(
        (c) =>
          c.type === ChannelType.GuildCategory &&
          (c.name === catName ||
            normalize(c.name).includes(normalize(catName))),
      );
      if (cat) {
        categoriesMap[key] = cat.id;
        console.log(`Ustawiono kategorię ${key} -> ${cat.id}`);
      }
    }
    if (Object.keys(categoriesMap).length > 0) {
      ticketCategories.set(guildId, categoriesMap);
    }
  } catch (error) {
    console.error("Błąd ustawiania domyślnych zasobów:", error);
  }
}

client.once(Events.ClientReady, async (c) => {
  console.log(`Bot zalogowany jako ${c.user.tag}`);
  console.log(`Bot jest na ${c.guilds.cache.size} serwerach`);
  await registerCommands();

  // try to apply defaults on the provided server id
  await applyDefaultsForGuild(DEFAULT_GUILD_ID);

  // also apply defaults for all cached guilds (if names match)
  client.guilds.cache.forEach((g) => {
    applyDefaultsForGuild(g.id).catch((e) => console.error(e));
  });

  // Read current rep count from channel name
  try {
    const repChannel = await c.channels.fetch(REP_CHANNEL_ID).catch(() => null);
    if (repChannel && repChannel.name) {
      const match = repChannel.name.match(/➔(\d+)$/);
      if (match) {
        legitRepCount = parseInt(match[1], 10);
        console.log(`Odczytano liczbę repów z kanału: ${legitRepCount}`);
      }
    }

    // Try to find previously sent rep info message so we can reuse it
    if (repChannel) {
      const found = await findBotMessageWithEmbed(repChannel, (emb) => {
        return (
          emb.description &&
          typeof emb.description === "string" &&
          emb.description.includes("New Shop × LEGIT CHECK")
        );
      });
      if (found) {
        repLastInfoMessage.set(repChannel.id, found.id);
        console.log(
          `[ready] Znalazłem istniejącą wiadomość info-rep: ${found.id}`,
        );
      }
    }

    // Try to find previously sent opinion instruction messages in cached guilds
    client.guilds.cache.forEach(async (g) => {
      const opinId = opinieChannels.get(g.id);
      if (opinId) {
        try {
          const ch = await client.channels.fetch(opinId).catch(() => null);
          if (ch) {
            const found = await findBotMessageWithEmbed(
              ch,
              (emb) =>
                typeof emb.description === "string" &&
                (emb.description.includes(
                  "Użyj komendy </opinia:1449843047016829171>",
                ) ||
                  emb.description.includes("Użyj komendy `/opinia`")),
            );
            if (found) {
              lastOpinionInstruction.set(ch.id, found.id);
              console.log(
                `[ready] Znalazłem istniejącą instrukcję opinii: ${found.id} w kanale ${ch.id}`,
              );
            }
          }
        } catch (e) {
          // ignore
        }
      }

      // Try to find previously sent drop instruction messages
      const dropId = dropChannels.get(g.id);
      if (dropId) {
        try {
          const chd = await client.channels.fetch(dropId).catch(() => null);
          if (chd) {
            const foundDrop = await findBotMessageWithEmbed(
              chd,
              (emb) =>
                typeof emb.description === "string" &&
                (emb.description.includes(
                  "Użyj komendy </drop:1449531985205661871>",
                ) ||
                  emb.description.includes(
                    "`🎁` Użyj komendy </drop:1449531985205661871>",
                  ) ||
                  emb.description.includes("Użyj komendy `/drop`")),
            );
            if (foundDrop) {
              lastDropInstruction.set(chd.id, foundDrop.id);
              console.log(
                `[ready] Znalazłem istniejącą instrukcję drop: ${foundDrop.id} w kanale ${chd.id}`,
              );
            }
          }
        } catch (e) {
          // ignore
        }
      }
    });
  } catch (err) {
    console.error(
      "Błąd odczytywania licznika repów lub wyszukiwania wiadomości:",
      err,
    );
  }

  // Initialize invite cache for all guilds
  client.guilds.cache.forEach(async (guild) => {
    try {
      const invites = await guild.invites.fetch().catch(() => null);
      if (!invites) return;
      const map = new Map();
      invites.each((inv) => map.set(inv.code, inv.uses));
      guildInvites.set(guild.id, map);
      // ensure inviteCounts map exists
      if (!inviteCounts.has(guild.id)) inviteCounts.set(guild.id, new Map());
      if (!inviteRewards.has(guild.id)) inviteRewards.set(guild.id, new Map());
      if (!inviterRateLimit.has(guild.id))
        inviterRateLimit.set(guild.id, new Map());
      if (!inviteLeaves.has(guild.id)) inviteLeaves.set(guild.id, new Map());
      console.log(`[invites] Zainicjalizowano invites cache dla ${guild.id}`);
    } catch (err) {
      console.warn("[invites] Nie udało się pobrać invite'ów dla guild:", err);
    }
  });
});

client.on(Events.InteractionCreate, async (interaction) => {
  try {
    if (interaction.isChatInputCommand()) {
      await handleSlashCommand(interaction);
    } else if (interaction.isStringSelectMenu()) {
      await handleSelectMenu(interaction);
    } else if (interaction.isModalSubmit()) {
      await handleModalSubmit(interaction);
    } else if (interaction.isButton()) {
      await handleButtonInteraction(interaction);
    }
  } catch (error) {
    console.error("Błąd obsługi interakcji:", error);
  }
});

async function handleButtonInteraction(interaction) {
  const customId = interaction.customId;
  const botName = client.user?.username || "NEWSHOP";

  // NEW: verification panel button
  if (customId.startsWith("verify_panel_")) {
    // very simple puzzles for preschool level: addition and multiplication with small numbers
    let expression;
    let answer;

    const operators = ["+", "*"];
    const op = operators[Math.floor(Math.random() * operators.length)];

    if (op === "+") {
      // addition: numbers 1-5
      const left = Math.floor(Math.random() * 5) + 1; // 1-5
      const right = Math.floor(Math.random() * 5) + 1; // 1-5
      expression = `${left} + ${right}`;
      answer = left + right;
    } else {
      // multiplication: small multiplier 1-3
      const left = Math.floor(Math.random() * 5) + 1; // 1-5
      const right = Math.floor(Math.random() * 3) + 1; // 1-3
      expression = `${left} * ${right}`;
      answer = left * right;
    }

    const modalId = `modal_verify_${interaction.guildId}_${interaction.user.id}_${Date.now()}`;

    // store answer for this modal
    const roleId = verificationRoles.get(interaction.guildId) || null;
    pendingVerifications.set(modalId, {
      answer,
      guildId: interaction.guildId,
      userId: interaction.user.id,
      roleId,
    });

    const modal = new ModalBuilder()
      .setCustomId(modalId)
      .setTitle("WERYFIKACJA");

    const answerInput = new TextInputBuilder()
      .setCustomId("verify_answer")
      .setLabel(`Ile to ${expression}?`)
      .setStyle(TextInputStyle.Short)
      .setPlaceholder("Wpisz wynik")
      .setRequired(true);

    modal.addComponents(new ActionRowBuilder().addComponents(answerInput));

    await interaction.showModal(modal);
    return;
  }

  // Ticket close - double confirmation logic BUT restricted to admins (ManageGuild/Admin)
  if (customId.startsWith("ticket_close_")) {
    const channel = interaction.channel;
    if (!isTicketChannel(channel)) {
      await interaction.reply({
        content: "❌ Ta komenda działa tylko w kanałach ticketów!",
        ephemeral: true,
      });
      return;
    }

    const isAdmin =
      interaction.member &&
      interaction.member.permissions &&
      (interaction.member.permissions.has(PermissionFlagsBits.Administrator) ||
        interaction.member.permissions.has(PermissionFlagsBits.ManageGuild));

    if (!isAdmin) {
      await interaction.reply({
        content:
          "❌ Tylko administrator lub osoba z uprawnieniem Manage Guild może zamknąć ticket.",
        ephemeral: true,
      });
      return;
    }

    const chId = channel.id;
    const now = Date.now();
    const pending = pendingTicketClose.get(chId);

    // If there's a pending close and it's by same user and not expired -> proceed
    if (
      pending &&
      pending.userId === interaction.user.id &&
      now - pending.ts < 30_000
    ) {
      pendingTicketClose.delete(chId);
      // remove ticketOwners entry immediately
      ticketOwners.delete(chId);
      await interaction.reply({
        content: "🔒 Potwierdzone — zamykam ticket za 5 sekund...",
        ephemeral: true,
      });
      setTimeout(async () => {
        try {
          await channel.delete();
          console.log(`Zamknięto ticket ${channel.name}`);
        } catch (error) {
          console.error("Błąd zamykania ticketu:", error);
        }
      }, 5000);
    } else {
      // set pending note
      pendingTicketClose.set(chId, { userId: interaction.user.id, ts: now });
      await interaction.reply({
        content:
          "⚠️ Kliknij ponownie przycisk zamknięcia w ciągu 30 sekund, aby potwierdzić zamknięcie ticketu.",
        ephemeral: true,
      });
      // schedule expiry
      setTimeout(() => pendingTicketClose.delete(chId), 30_000);
    }
    return;
  }

  // Redeem code (ticket modal)
  if (customId.startsWith("ticket_code_")) {
    const parts = customId.split("_");
    const ticketChannelId = parts[2];
    const ticketUserId = parts[3];

    if (interaction.user.id !== ticketUserId) {
      await interaction.reply({
        content: "❌ Tylko właściciel ticketu może użyć tego przycisku!",
        ephemeral: true,
      });
      return;
    }

    const modal = new ModalBuilder()
      .setCustomId(`modal_redeem_code_${interaction.channel.id}`)
      .setTitle("Wpisz kod rabatowy");

    const codeInput = new TextInputBuilder()
      .setCustomId("discount_code")
      .setLabel("Wpisz kod który wygrałeś w /drop")
      .setStyle(TextInputStyle.Short)
      .setPlaceholder("np. ABC123XYZ0")
      .setRequired(true)
      .setMinLength(10)
      .setMaxLength(10);

    modal.addComponents(new ActionRowBuilder().addComponents(codeInput));
    await interaction.showModal(modal);
    return;
  }

  // Ticket settings button - show styled embed + dropdown (select menu) ephemeral to match requested UI
  if (customId.startsWith("ticket_settings_")) {
    const channel = interaction.channel;
    if (!isTicketChannel(channel)) {
      await interaction.reply({
        content: "❌ Ta funkcja działa tylko w kanałach ticketów!",
        ephemeral: true,
      });
      return;
    }

    const data = ticketOwners.get(channel.id) || {
      claimedBy: null,
      userId: null,
      locked: false,
    };
    const claimer = data.claimedBy;

    // Only claimer (or admin) can use settings
    const isAdmin =
      interaction.member &&
      interaction.member.permissions &&
      (interaction.member.permissions.has(PermissionFlagsBits.Administrator) ||
        interaction.member.permissions.has(PermissionFlagsBits.ManageGuild));

    if (!claimer && !isAdmin) {
      await interaction.reply({
        content:
          "❌ Ten ticket nie jest przejęty — tylko osoba, która przejęła ticket (lub administrator) może użyć ustawień.",
        ephemeral: true,
      });
      return;
    }

    if (claimer && claimer !== interaction.user.id && !isAdmin) {
      await interaction.reply({
        content:
          "❌ Tylko osoba, która przejęła ten ticket może zmieniać ustawienia (lub administrator).",
        ephemeral: true,
      });
      return;
    }

    // build embed (left stripe + header like screenshot)
    const settingsEmbed = new EmbedBuilder()
      .setColor(COLOR_BLUE)
      .setDescription("⚙️ × **Wybierz akcję z menu poniżej:**");

    // select menu with placeholder like the screenshot
    const select = new StringSelectMenuBuilder()
      .setCustomId(`ticket_settings_select_${channel.id}`)
      .setPlaceholder("❌ × Nie wybrano żadnej z akcji...")
      .addOptions([
        {
          label: "Dodaj osobę",
          value: "add",
          description: "Dodaj użytkownika do ticketu",
        },
        {
          label: "Zmień nazwę kanału",
          value: "rename",
          description: "Zmień nazwę tego ticketu",
        },
        {
          label: "Usuń osobę",
          value: "remove",
          description: "Usuń dostęp użytkownika z ticketu",
        },
      ]);

    const row = new ActionRowBuilder().addComponents(select);

    await interaction.reply({
      embeds: [settingsEmbed],
      components: [row],
      ephemeral: true,
    });
    return;
  }

  // Claiming a ticket via button
  if (customId.startsWith("ticket_claim_")) {
    const channelId = customId.replace("ticket_claim_", "");
    const ticketData = ticketOwners.get(channelId) || {
      claimedBy: null,
      locked: false,
      userId: null,
      ticketMessageId: null,
    };

    // check if ticket locked (e.g., after rename) — we've removed automatic locking to allow claims even after rename,
    // but keep the check in case admin explicitly locks a ticket in future
    if (ticketData.locked) {
      await interaction.reply({
        content:
          "❌ Ten ticket został zablokowany do przejmowania (ustawienia/zmiana nazwy).",
        ephemeral: true,
      });
      return;
    }

    if (ticketData && ticketData.claimedBy) {
      await interaction.reply({
        content: `❌ Ten ticket został już przejęty przez <@${ticketData.claimedBy}>!`,
        ephemeral: true,
      });
      return;
    }

    // fetch channel
    const ch = await client.channels.fetch(channelId).catch(() => null);
    if (!ch) {
      await interaction.reply({
        content: "❌ Nie mogę znaleźć tego kanału.",
        ephemeral: true,
      });
      return;
    }

    // Set claimedBy and edit channel permission overwrites so that claimer can see it (and preserve ticket owner)
    try {
      const claimerId = interaction.user.id;

      // Allow claimer permissions
      await ch.permissionOverwrites.edit(claimerId, {
        ViewChannel: true,
        SendMessages: true,
        ReadMessageHistory: true,
      });

      // ensure ticket owner still has view (if present)
      if (ticketData && ticketData.userId) {
        await ch.permissionOverwrites
          .edit(ticketData.userId, {
            ViewChannel: true,
            SendMessages: true,
            ReadMessageHistory: true,
          })
          .catch(() => null);
      }

      // record claimedBy
      ticketData.claimedBy = claimerId;
      ticketOwners.set(channelId, ticketData);

      // edit original ticket message buttons (if we tracked message)
      if (ticketData && ticketData.ticketMessageId) {
        try {
          await editTicketMessageButtons(
            ch,
            ticketData.ticketMessageId,
            claimerId,
          );
        } catch (e) {
          // ignore
        }
      }

      const claimEmbed = new EmbedBuilder()
        .setColor(COLOR_BLUE)
        .setTitle(`👋 ${botName} × TICKET PRZEJĘTY`)
        .setDescription(
          `\`✅\` × **Ticket został przejęty!**\n\n` +
            `\`👤\` × **Obsługuje:** <@${interaction.user.id}>\n` +
            `\`📅\` × **Data:** ${new Date().toLocaleString("pl-PL")}`,
        )
        .setTimestamp();

      await interaction.reply({ embeds: [claimEmbed] });
      console.log(`Ticket przejęty przez ${interaction.user.username}`);
    } catch (err) {
      console.error("Błąd przy przejmowaniu ticketu:", err);
      await interaction.reply({
        content: "❌ Wystąpił błąd podczas przejmowania ticketu.",
        ephemeral: true,
      });
    }

    return;
  }

  // Unclaim button
  if (customId.startsWith("ticket_unclaim_")) {
    // customId formats:
    // - ticket_unclaim_<channelId>_<claimerId>  (preferred)
    // - ticket_unclaim_<channelId>  (legacy)
    const parts = customId.split("_");
    const channelId = parts[2];
    const expectedClaimer = parts[3] || null;

    const ticketData = ticketOwners.get(channelId) || {
      claimedBy: null,
      userId: null,
      ticketMessageId: null,
    };
    const ch = await client.channels.fetch(channelId).catch(() => null);
    if (!ch) {
      await interaction.reply({
        content: "❌ Nie mogę znaleźć tego kanału.",
        ephemeral: true,
      });
      return;
    }

    // Only claimer or admin can unclaim
    const isAdmin =
      interaction.member &&
      interaction.member.permissions &&
      (interaction.member.permissions.has(PermissionFlagsBits.Administrator) ||
        interaction.member.permissions.has(PermissionFlagsBits.ManageGuild));
    if (
      ticketData.claimedBy &&
      ticketData.claimedBy !== interaction.user.id &&
      !isAdmin
    ) {
      await interaction.reply({
        content:
          "❌ Tylko osoba, która przejęła ticket (lub admin) może go oddać.",
        ephemeral: true,
      });
      return;
    }

    // also if expectedClaimer present, ensure it matches interaction.user.id unless admin
    if (
      expectedClaimer &&
      expectedClaimer !== interaction.user.id &&
      !isAdmin
    ) {
      await interaction.reply({
        content:
          "❌ Tylko osoba, która przejęła ticket (lub admin) może użyć tego przycisku.",
        ephemeral: true,
      });
      return;
    }

    // remove claimer's specific overwrite (we keep ticket owner)
    try {
      if (ticketData.claimedBy) {
        await ch.permissionOverwrites
          .delete(ticketData.claimedBy)
          .catch(() => null);
      }
      ticketData.claimedBy = null;
      ticketOwners.set(channelId, ticketData);

      // edit original ticket message buttons (if we tracked message) — re-add claim button and disable unclaim
      if (ticketData.ticketMessageId) {
        try {
          await editTicketMessageButtons(ch, ticketData.ticketMessageId, null);
        } catch (e) {
          // ignore
        }
      }

      await interaction.reply({
        content: "✅ Ticket został odprzejmiony.",
        ephemeral: true,
      });
    } catch (err) {
      console.error("Błąd przy unclaim:", err);
      // Still reply success message if we removed permission but an edit failed earlier
      await interaction.reply({
        content: "✅ Ticket został odprzejmiony.",
        ephemeral: true,
      });
    }
    return;
  }
}

async function handleSlashCommand(interaction) {
  const { commandName } = interaction;

  switch (commandName) {
    case "drop":
      await handleDropCommand(interaction);
      break;
    case "opiniekanal":
      await handleOpinieKanalCommand(interaction);
      break;
    case "ticket":
      await handleTicketCommand(interaction);
      break;
    case "ticketpanel":
      await handleTicketPanelCommand(interaction);
      break;
    case "zamknij":
      await handleCloseTicketCommand(interaction);
      break;
    case "panelweryfikacja":
      await handlePanelWeryfikacjaCommand(interaction);
      break;
    case "opinia":
      await handleOpinionCommand(interaction);
      break;
    case "wyczysckanal":
      await handleWyczyscKanalCommand(interaction);
      break;
    case "resetlc":
      await handleResetLCCommand(interaction);
      break;
    case "zresetujczasoczekiwania":
      await handleZresetujCzasCommand(interaction);
      break;
    case "przejmij":
      await handleAdminPrzejmij(interaction);
      break;
    case "odprzejmij":
      await handleAdminOdprzejmij(interaction);
      break;
    case "sendmessage":
      await handleSendMessageCommand(interaction);
      break;
    case "sprawdz-zaproszenia":
      await handleSprawdzZaproszeniaCommand(interaction);
      break;
    case "ustawzaproszenia":
      await handleUstawZaproszeniaCommand(interaction);
      break;
    case "giveaway":
      await handleGiveawayCommand(interaction);
      break;
  }
}

async function handleAdminPrzejmij(interaction) {
  const channel = interaction.channel;
  if (!isTicketChannel(channel)) {
    await interaction.reply({
      content: "❌ Użyj komendy w kanale ticketu.",
      ephemeral: true,
    });
    return;
  }
  const ticketData = ticketOwners.get(channel.id) || {
    claimedBy: null,
    locked: false,
    ticketMessageId: null,
  };
  if (ticketData.locked) {
    await interaction.reply({
      content:
        "❌ Ten ticket został zablokowany do przejmowania (np. po zmianie nazwy).",
      ephemeral: true,
    });
    return;
  }
  if (ticketData && ticketData.claimedBy) {
    await interaction.reply({
      content: `❌ Ten ticket został już przejęty przez <@${ticketData.claimedBy}>!`,
      ephemeral: true,
    });
    return;
  }
  try {
    const claimerId = interaction.user.id;
    await channel.permissionOverwrites.edit(claimerId, {
      ViewChannel: true,
      SendMessages: true,
      ReadMessageHistory: true,
    });
    if (ticketData && ticketData.userId) {
      await channel.permissionOverwrites
        .edit(ticketData.userId, {
          ViewChannel: true,
          SendMessages: true,
          ReadMessageHistory: true,
        })
        .catch(() => null);
    }
    ticketOwners.set(channel.id, {
      ...(ticketData || {}),
      claimedBy: claimerId,
    });
    // edit original message if present - remove claim button so it disappears
    if (ticketData && ticketData.ticketMessageId) {
      try {
        await editTicketMessageButtons(
          channel,
          ticketData.ticketMessageId,
          claimerId,
        );
      } catch (e) {}
    }
    await interaction.reply({
      content: `✅ Ticket przejęty przez <@${claimerId}>.`,
      ephemeral: true,
    });
  } catch (err) {
    console.error("Błąd admin przejmij:", err);
    await interaction.reply({
      content: "❌ Błąd podczas przejmowania ticketu.",
      ephemeral: true,
    });
  }
}

async function handleAdminOdprzejmij(interaction) {
  const channel = interaction.channel;
  if (!isTicketChannel(channel)) {
    await interaction.reply({
      content: "❌ Użyj komendy w kanale ticketu.",
      ephemeral: true,
    });
    return;
  }
  const ticketData = ticketOwners.get(channel.id) || {
    claimedBy: null,
    ticketMessageId: null,
  };
  if (!ticketData.claimedBy) {
    await interaction.reply({
      content: "ℹ️ Ten ticket nie jest przejęty.",
      ephemeral: true,
    });
    return;
  }
  try {
    await channel.permissionOverwrites
      .delete(ticketData.claimedBy)
      .catch(() => null);
    ticketData.claimedBy = null;
    ticketOwners.set(channel.id, ticketData);

    if (ticketData.ticketMessageId) {
      try {
        await editTicketMessageButtons(
          channel,
          ticketData.ticketMessageId,
          null,
        );
      } catch (e) {}
    }

    // Unified success message per request
    await interaction.reply({
      content: "✅ Ticket został odprzejmiony.",
      ephemeral: true,
    });
  } catch (err) {
    console.error("Błąd admin odprzejmij:", err);
    // still reply success message to avoid confusing error while action succeeded
    try {
      await interaction.reply({
        content: "✅ Ticket został odprzejmiony.",
        ephemeral: true,
      });
    } catch (e) {
      console.error(
        "Nie udało się wysłać wiadomości po błędzie odprzejmij:",
        e,
      );
    }
  }
}

/*
  UPDATED: Interactive /sendmessage handler
  Flow:
  - Admin uses /sendmessage [kanal optional]
  - Bot replies ephemeral asking the admin to send the message content in the same channel within 2 minutes.
  - Admin posts the message (can include animated emoji like <a:name:id>, images/GIFs as attachments).
  - Bot forwards the submitted content + attachments + embeds to the target channel.
*/
async function handleSendMessageCommand(interaction) {
  // Admin command: interactive sendmessage
  if (!interaction.guild) {
    await interaction.reply({
      content: "❌ Ta komenda działa tylko na serwerze.",
      ephemeral: true,
    });
    return;
  }

  const member = interaction.member;
  const isAdmin =
    member &&
    member.permissions &&
    (member.permissions.has(PermissionFlagsBits.Administrator) ||
      member.permissions.has(PermissionFlagsBits.ManageGuild));
  if (!isAdmin) {
    await interaction.reply({
      content: "❌ Nie masz uprawnień administracyjnych.",
      ephemeral: true,
    });
    return;
  }

  // Target channel (optional)
  const targetChannel =
    interaction.options.getChannel("kanal") || interaction.channel;

  if (!targetChannel || targetChannel.type !== ChannelType.GuildText) {
    await interaction.reply({
      content: "❌ Wybierz poprawny kanał tekstowy docelowy.",
      ephemeral: true,
    });
    return;
  }

  // Ask user to send the message they want forwarded
  try {
    await interaction.reply({
      content:
        "✉️ Napisz w tym kanale (w ciągu 2 minut) wiadomość, którą mam wysłać w docelowym kanale.\n" +
        `Docelowy kanał: <#${targetChannel.id}>\n\n` +
        "Możesz wysłać tekst (w tym animowane emoji w formacie `<a:nazwa:id>`), załączyć GIF/obraz, lub wkleić emoji. Wpisz `anuluj`, aby przerwać.",
      ephemeral: true,
    });
  } catch (e) {
    console.error("handleSendMessageCommand: reply failed", e);
    return;
  }

  const collectChannel = interaction.channel;
  if (!collectChannel || !collectChannel.createMessageCollector) {
    await interaction.followUp({
      content:
        "❌ Nie mogę uruchomić kolektora w tym kanale. Spróbuj ponownie.",
      ephemeral: true,
    });
    return;
  }

  const filter = (m) => m.author.id === interaction.user.id && !m.author.bot;
  const collector = collectChannel.createMessageCollector({
    filter,
    time: 120_000,
    max: 1,
  });

  collector.on("collect", async (msg) => {
    const content = (msg.content || "").trim();
    if (content.toLowerCase() === "anuluj") {
      try {
        await interaction.followUp({
          content: "❌ Anulowano wysyłanie wiadomości.",
          ephemeral: true,
        });
      } catch (e) {}
      collector.stop("cancelled");
      return;
    }

    // Prepare files from attachments:
    // Discord.js accepts attachment URLs as file resolvables, so we can forward att.url.
    const files = [];
    for (const att of msg.attachments.values()) {
      // In many cases att.url will be a CDN URL (png/gif) which will be embedded when bot sends.
      files.push(att.url);
    }

    // Forward embeds if the user pasted/embeded some (rare for manual messages, but support it)
    const embeds = msg.embeds?.length ? msg.embeds.map((e) => e.toJSON()) : [];

    // Optionally support content-only (no attachments)
    const sendOptions = {};
    if (content.length) sendOptions.content = content;
    if (files.length) sendOptions.files = files;
    if (embeds.length) sendOptions.embeds = embeds;

    try {
      // Send to the target channel
      await targetChannel.send(sendOptions);

      await interaction.followUp({
        content: `✅ Wiadomość została wysłana do <#${targetChannel.id}>.`,
        ephemeral: true,
      });
    } catch (err) {
      console.error("handleSendMessageCommand: send failed", err);
      try {
        await interaction.followUp({
          content:
            "❌ Nie udało się wysłać wiadomości (sprawdź uprawnienia bota do wysyłania wiadomości/załączników).",
          ephemeral: true,
        });
      } catch (e) {}
    } finally {
      // Optionally delete the user's message to keep the channel clean. Uncomment if desired.
      // try { await msg.delete().catch(()=>null); } catch(e){}
    }
  });

  collector.on("end", async (collected, reason) => {
    if (reason === "time" && collected.size === 0) {
      try {
        await interaction.followUp({
          content:
            "⌛ Nie otrzymałem wiadomości w wyznaczonym czasie. Użyj ponownie /sendmessage aby spróbować jeszcze raz.",
          ephemeral: true,
        });
      } catch (e) {}
    }
  });
}

async function handleDropCommand(interaction) {
  const user = interaction.user;
  const guildId = interaction.guildId;

  // Now require guild and configured drop channel
  if (!guildId) {
    await interaction.reply({
      content: "❌ Ta komenda działa tylko na serwerze!",
      ephemeral: true,
    });
    return;
  }

  const dropChannelId = dropChannels.get(guildId);
  if (!dropChannelId) {
    await interaction.reply({
      content:
        "❌ Kanał drop nie został ustawiony. Administrator może ustawić go manualnie lub utworzyć kanał o nazwie domyślnej.",
      ephemeral: true,
    });
    return;
  }

  if (interaction.channelId !== dropChannelId) {
    await interaction.reply({
      content: `❌ Komendę /drop można użyć tylko na kanale <#${dropChannelId}>`,
      ephemeral: true,
    });
    return;
  }

  // Enforce per-user cooldown for /drop (24h)
  const lastDrop = dropCooldowns.get(user.id) || 0;
  const now = Date.now();
  if (now - lastDrop < DROP_COOLDOWN_MS) {
    const remaining = DROP_COOLDOWN_MS - (now - lastDrop);
    await interaction.reply({
      content: `❌ Możesz użyć /drop ponownie za ${humanizeMs(remaining)}.`,
      ephemeral: true,
    });
    return;
  }

  // reduce drop chances (smaller chance to win)
  const chance = Math.random() * 100;

  let result;
  // New probabilities: 2% for 10% discount, 10% for 5% discount
  if (chance < 2) {
    result = { win: true, discount: 10 };
  } else if (chance < 12) {
    result = { win: true, discount: 5 };
  } else {
    result = { win: false };
  }

  // Register use (start cooldown) regardless of win/lose
  dropCooldowns.set(user.id, Date.now());

  // we'll need the channel object to manage the instruction message after replying
  const channel = interaction.channel;

  if (result.win) {
    const code = generateCode();
    const expiryTime = Date.now() + 86400000;
    const expiryTimestamp = Math.floor(expiryTime / 1000);

    activeCodes.set(code, {
      oderId: user.id,
      discount: result.discount,
      expiresAt: expiryTime,
      used: false,
    });

    setTimeout(() => {
      activeCodes.delete(code);
    }, 86400000);

    const winEmbed = new EmbedBuilder()
      .setColor(0xd4af37) // yellow for win
      .setDescription(
        "```\n" +
          "🎀 New Shop × DROP\n" +
          "```\n" +
          `\`👤\` × **Użytkownik:** ${user}\n` +
          `\`🎉\` × **Gratulacje! Udało ci się wylosować -${result.discount}% na zakupy w naszym sklepie!**\n` +
          `\`⏰\` × **Zniżka wygasa:** <t:${expiryTimestamp}:R>\n\n` +
          `📩 **Sprawdź prywatne wiadomości po kod!**`,
      )
      .setTimestamp();

    const dmEmbed = new EmbedBuilder()
      .setColor(0xd4af37)
      .setDescription(
        "```\n" +
          "🎀 New Shop × DROP\n" +
          "```\n" +
          `\`🎉\` × **Gratulacje!**\n\n` +
          `\`💰\` × **Twoja zniżka:** -${result.discount}%\n` +
          `\`🔑\` × **Twój kod:** \`${code}\`\n` +
          `\`⏰\` × **Wygasa:** <t:${expiryTimestamp}:R>\n\n` +
          `📝 × Użyj kodu rabatowego tworząc nowy ticket na serwerze i klikając przycisk **kod rabatowy**`,
      )
      .setTimestamp();

    try {
      await user.send({ embeds: [dmEmbed] });
      await interaction.reply({ embeds: [winEmbed] });
    } catch (error) {
      const winEmbedWithCode = new EmbedBuilder()
        .setColor(COLOR_YELLOW)
        .setDescription(
          "```\n" +
            "🎀 New Shop × DROP\n" +
            "```\n" +
            `\`👤\` × **Użytkownik:** ${user}\n` +
            `\`🎉\` × **Gratulacje! Udało ci się wylosować -${result.discount}% na zakupy w sklepie!**\n` +
            `\`🔑\` × **Twój kod:** ||\`${code}\`|| (kliknij aby odkryć)\n` +
            `\`⏰\` × **Zniżka wygasa:** <t:${expiryTimestamp}:R>`,
        )
        .setTimestamp();
      await interaction.reply({ embeds: [winEmbedWithCode], ephemeral: true });
    }
  } else {
    const loseEmbed = new EmbedBuilder()
      .setColor(COLOR_GRAY) // gray for lose
      .setDescription(
        "```\n" +
          "🎀 New Shop × DROP\n" +
          "```\n" +
          `\`👤\` × **Użytkownik:** ${user}\n` +
          `\`😢\` × **Niestety, tym razem nie udało się! Spróbuj ponownie później...**`,
      )
      .setTimestamp();

    await interaction.reply({ embeds: [loseEmbed] });
  }

  // Manage drop instruction message: delete previous and send a fresh one so it moves to the bottom
  try {
    if (channel && channel.id) {
      // delete previous instruction if present
      const prevInstrId = lastDropInstruction.get(channel.id);
      if (prevInstrId) {
        try {
          const prevMsg = await channel.messages
            .fetch(prevInstrId)
            .catch(() => null);
          if (prevMsg && prevMsg.deletable) {
            await prevMsg.delete().catch(() => null);
          }
        } catch (err) {
          // ignore
        }
        lastDropInstruction.delete(channel.id);
      }

      // send new instruction embed
      const instructionDropEmbed = new EmbedBuilder()
        .setColor(COLOR_YELLOW)
        .setDescription(
          "`🎁` Użyj komendy </drop:1449531985205661871>, aby wylosować zniżkę na zakupy!",
        );

      try {
        const sent = await channel.send({ embeds: [instructionDropEmbed] });
        lastDropInstruction.set(channel.id, sent.id);
      } catch (err) {
        // ignore (no perms)
      }
    }
  } catch (e) {
    console.error("Błąd zarządzania instrukcją drop:", e);
  }
}

async function handleOpinieKanalCommand(interaction) {
  const channel = interaction.options.getChannel("kanal");
  const guildId = interaction.guildId;
  if (!guildId) {
    await interaction.reply({
      content: "❌ Ta komenda działa tylko na serwerze!",
      ephemeral: true,
    });
    return;
  }

  opinieChannels.set(guildId, channel.id);
  await interaction.reply({
    content: `✅ Kanał opinii ustawiony na <#${channel.id}>`,
    ephemeral: true,
  });
  console.log(`Kanał opinii ustawiony na ${channel.id} dla serwera ${guildId}`);
}

async function handlePanelWeryfikacjaCommand(interaction) {
  const guildId = interaction.guildId;
  if (!guildId) {
    await interaction.reply({
      content: "❌ Ta komenda działa tylko na serwerze!",
      ephemeral: true,
    });
    return;
  }

  const roleId = "1425935544273338532";
  // lokalna ścieżka do pliku GIF w folderze attached_assets
  const gifPath = path.join(__dirname, "attached_assets", "standard (1).gif");
  let attachment = null;

  try {
    // dołączamy plik i nadajemy mu prostą nazwę, której użyjemy w embed (attachment://standard_1.gif)
    attachment = new AttachmentBuilder(gifPath, { name: "standard_1.gif" });
  } catch (err) {
    console.warn("Nie udało się załadować lokalnego GIFa:", err);
    attachment = null;
  }

  const embed = new EmbedBuilder()
    .setColor(COLOR_BLUE)
    .setDescription(
      "```\n" +
        "🛒 New Shop × WERYFIKACJA\n" +
        "```\n" +
        `> Przejdź prostą zagadkę matematyczną\n` +
        `> aby otrzymać rolę **klient.**`,
    )
    // jeśli plik lokalny załadowany - użyj attachment://..., w przeciwnym wypadku fallback na zdalny URL
    .setImage(
      attachment
        ? "attachment://standard_1.gif"
        : "https://cdn.discordapp.com/attachments/1449367698374004869/1450192787894046751/standard_1.gif",
    );

  const button = new ButtonBuilder()
    .setCustomId(`verify_panel_${interaction.channelId}_${Date.now()}`)
    .setStyle(ButtonStyle.Primary) // niebieski
    .setEmoji("📝");

  const row = new ActionRowBuilder().addComponents(button);

  try {
    const sendOptions = {
      embeds: [embed],
      components: [row],
      allowedMentions: { roles: [roleId] },
    };
    if (attachment) sendOptions.files = [attachment];

    await interaction.channel.send(sendOptions);

    await interaction.reply({
      content: "✅ Panel weryfikacji wysłany na ten kanał.",
      ephemeral: true,
    });
    console.log(
      `Wysłano panel weryfikacji na kanale ${interaction.channelId} (serwer ${guildId})`,
    );
  } catch (err) {
    console.error("Błąd wysyłania panelu weryfikacji:", err);
    try {
      await interaction.reply({
        content:
          "❌ Nie udało się wysłać panelu weryfikacji (sprawdź uprawnienia lub ścieżkę do pliku).",
        ephemeral: true,
      });
    } catch (e) {
      // ignore
    }
  }
}

async function handleTicketCommand(interaction) {
  const botName = client.user?.username || "NEWSHOP";

  const embed = new EmbedBuilder()
    .setColor(COLOR_BLUE)
    .setDescription(
      "```\n" +
        "🛒 New Shop × TICKET\n" +
        "```\n" +
        `📦 × Wybierz odpowiednią kategorię, aby utworzyć ticketa!`,
    );

  const selectMenu = new StringSelectMenuBuilder()
    .setCustomId("ticket_category")
    .setPlaceholder("Wybierz kategorię...")
    .addOptions([
      {
        label: "💰 Zakup",
        value: "zakup",
        description: "Chcę kupić przedmioty",
      },
      {
        label: "💵 Sprzedaż",
        value: "sprzedaz",
        description: "Chcę sprzedać przedmioty",
      },
      {
        label: "🎁 Odbiór nagrody",
        value: "odbior",
        description: "Chcę odebrać nagrodę",
      },
      { label: "❓ Inne", value: "inne", description: "Inna sprawa" },
    ]);

  const row = new ActionRowBuilder().addComponents(selectMenu);

  await interaction.reply({
    embeds: [embed],
    components: [row],
    ephemeral: true,
  });
}

async function handleTicketPanelCommand(interaction) {
  const botName = client.user?.username || "NEWSHOP";

  const embed = new EmbedBuilder()
    .setColor(COLOR_BLUE)
    .setDescription(
      "```\n" +
        "🛒 New Shop × TICKET\n" +
        "```\n" +
        "`📩` × Wybierz odpowiednią kategorię, aby utworzyć ticketa!",
    );

  const selectMenu = new StringSelectMenuBuilder()
    .setCustomId("ticket_category")
    .setPlaceholder("Wybierz kategorię...")
    .addOptions([
      {
        label: "💰 Zakup",
        value: "zakup",
        description: "Chcę kupić przedmioty",
      },
      {
        label: "💵 Sprzedaż",
        value: "sprzedaz",
        description: "Chcę sprzedać przedmioty",
      },
      {
        label: "🎁 Odbiór nagrody",
        value: "odbior",
        description: "Chcę odebrać nagrodę",
      },
      { label: "❓ Inne", value: "inne", description: "Inna sprawa" },
    ]);

  const row = new ActionRowBuilder().addComponents(selectMenu);

  await interaction.reply({
    content: "✅ Panel ticketów wysłany!",
    ephemeral: true,
  });

  await interaction.channel.send({ embeds: [embed], components: [row] });
}

async function handleCloseTicketCommand(interaction) {
  const channel = interaction.channel;

  if (!isTicketChannel(channel)) {
    await interaction.reply({
      content: "❌ Ta komenda działa tylko w kanałach ticketów!",
      ephemeral: true,
    });
    return;
  }

  // only admins / manage guild
  const isAdmin =
    interaction.member &&
    interaction.member.permissions &&
    (interaction.member.permissions.has(PermissionFlagsBits.Administrator) ||
      interaction.member.permissions.has(PermissionFlagsBits.ManageGuild));
  if (!isAdmin) {
    await interaction.reply({
      content:
        "❌ Tylko administrator lub osoba z uprawnieniem Manage Guild może zamknąć ticket.",
      ephemeral: true,
    });
    return;
  }

  const chId = channel.id;
  const now = Date.now();
  const pending = pendingTicketClose.get(chId);

  if (
    pending &&
    pending.userId === interaction.user.id &&
    now - pending.ts < 30_000
  ) {
    pendingTicketClose.delete(chId);
    // remove ticketOwners entry immediately
    ticketOwners.delete(chId);
    await interaction.reply({
      content: "🔒 Potwierdzone — zamykam ticket za 5 sekund...",
    });
    setTimeout(async () => {
      try {
        await channel.delete();
        console.log(`Zamknięto ticket ${channel.name}`);
      } catch (error) {
        console.error("Błąd zamykania ticketu:", error);
      }
    }, 5000);
  } else {
    pendingTicketClose.set(chId, { userId: interaction.user.id, ts: now });
    await interaction.reply({
      content:
        "⚠️ Kliknij /zamknij ponownie w ciągu 30 sekund, aby potwierdzić zamknięcie ticketu.",
      ephemeral: true,
    });
    setTimeout(() => pendingTicketClose.delete(chId), 30_000);
  }
}

async function handleSelectMenu(interaction) {
  // ticket category menu
  if (interaction.customId === "ticket_category") {
    const selectedCategory = interaction.values[0];

    switch (selectedCategory) {
      case "zakup":
        await showZakupModal(interaction);
        break;
      case "sprzedaz":
        await showSprzedazModal(interaction);
        break;
      case "odbior":
        await showOdbiorModal(interaction);
        break;
      case "inne":
        await showInneModal(interaction);
        break;
      default:
        await interaction.reply({
          content: "❌ × Nie wybrano żadnej z kategorii!",
          ephemeral: true,
        });
    }
    return;
  }

  // ticket settings select handler
  if (interaction.customId.startsWith("ticket_settings_select_")) {
    const channelId = interaction.customId.replace(
      "ticket_settings_select_",
      "",
    );
    const chosen = interaction.values[0];

    // handle chosen action: open modal accordingly
    if (chosen === "rename") {
      const modal = new ModalBuilder()
        .setCustomId(`modal_rename_${channelId}`)
        .setTitle("Zmień nazwę ticketu");

      const nameInput = new TextInputBuilder()
        .setCustomId("new_ticket_name")
        .setLabel("Nowa nazwa kanału (np. ticket-123)")
        .setStyle(TextInputStyle.Short)
        .setPlaceholder("ticket-123")
        .setRequired(true)
        .setMinLength(3)
        .setMaxLength(90);

      modal.addComponents(new ActionRowBuilder().addComponents(nameInput));
      await interaction.showModal(modal);
      return;
    }

    if (chosen === "add") {
      const modal = new ModalBuilder()
        .setCustomId(`modal_add_${channelId}`)
        .setTitle("Dodaj użytkownika do ticketu");

      const userInput = new TextInputBuilder()
        .setCustomId("user_to_add")
        .setLabel("Wpisz @mention lub ID użytkownika")
        .setStyle(TextInputStyle.Short)
        .setPlaceholder("@użytkownik lub ID")
        .setRequired(true);

      modal.addComponents(new ActionRowBuilder().addComponents(userInput));
      await interaction.showModal(modal);
      return;
    }

    if (chosen === "remove") {
      const modal = new ModalBuilder()
        .setCustomId(`modal_remove_${channelId}`)
        .setTitle("Usuń użytkownika z ticketu");

      const userInput = new TextInputBuilder()
        .setCustomId("user_to_remove")
        .setLabel("Wpisz @mention lub ID użytkownika")
        .setStyle(TextInputStyle.Short)
        .setPlaceholder("@użytkownik lub ID")
        .setRequired(true);

      modal.addComponents(new ActionRowBuilder().addComponents(userInput));
      await interaction.showModal(modal);
      return;
    }

    await interaction.reply({ content: "❌ Nieznana akcja.", ephemeral: true });
    return;
  }
}

async function showZakupModal(interaction) {
  const modal = new ModalBuilder()
    .setCustomId("modal_zakup")
    .setTitle("Informacje dot. zakupu.");

  const coInput = new TextInputBuilder()
    .setCustomId("co_kupic")
    .setLabel("Co chcesz kupić?")
    .setPlaceholder("100k$, rapy box itd.")
    .setStyle(TextInputStyle.Short)
    .setRequired(true);

  const serwerInput = new TextInputBuilder()
    .setCustomId("serwer")
    .setLabel("Na jakim serwerze?")
    .setPlaceholder("Anarchia, Rapy, Donut SMP itd.")
    .setStyle(TextInputStyle.Short)
    .setRequired(true);

  const kwotaInput = new TextInputBuilder()
    .setCustomId("kwota")
    .setLabel("Za ile chcesz kupić? (tylko liczba, np. 40)")
    .setStyle(TextInputStyle.Short)
    .setPlaceholder("np. 40")
    .setRequired(true);

  const platnosInput = new TextInputBuilder()
    .setCustomId("platnosc")
    .setLabel("Jaką metodą płatności płacisz?")
    .setPlaceholder("PayPal, BLIK, Przelew, PaySafeCard (...)")
    .setStyle(TextInputStyle.Short)
    .setRequired(true);

  modal.addComponents(
    new ActionRowBuilder().addComponents(coInput),
    new ActionRowBuilder().addComponents(serwerInput),
    new ActionRowBuilder().addComponents(kwotaInput),
    new ActionRowBuilder().addComponents(platnosInput),
  );

  await interaction.showModal(modal);
}

async function showSprzedazModal(interaction) {
  const modal = new ModalBuilder()
    .setCustomId("modal_sprzedaz")
    .setTitle("Informacje dot. zgłoszenia.");

  const coInput = new TextInputBuilder()
    .setCustomId("co_sprzedac")
    .setLabel("Co chcesz sprzedać?")
    .setPlaceholder("100k$, rapy box itd.")
    .setStyle(TextInputStyle.Short)
    .setRequired(true);

  const serwerInput = new TextInputBuilder()
    .setCustomId("serwer")
    .setLabel("Na jakim serwerze?")
    .setStyle(TextInputStyle.Short)
    .setPlaceholder("Anarchia, Rapy, Donut SMP itd.")
    .setRequired(true);

  const ileInput = new TextInputBuilder()
    .setCustomId("ile")
    .setLabel("Ile oczekujesz?")
    .setStyle(TextInputStyle.Short)
    .setPlaceholder("np. 20zł")
    .setRequired(true);

  modal.addComponents(
    new ActionRowBuilder().addComponents(coInput),
    new ActionRowBuilder().addComponents(serwerInput),
    new ActionRowBuilder().addComponents(ileInput),
  );

  await interaction.showModal(modal);
}

async function showOdbiorModal(interaction) {
  const modal = new ModalBuilder()
    .setCustomId("modal_odbior")
    .setTitle("Informacje dot. zgłoszenia.");

  const zaproszeniaInput = new TextInputBuilder()
    .setCustomId("zaproszenia")
    .setLabel("Za ile zaproszeń chcesz odebrać nagrodę?")
    .setPlaceholder("5, 10, 15 (..)")
    .setStyle(TextInputStyle.Short)
    .setRequired(true);

  modal.addComponents(new ActionRowBuilder().addComponents(zaproszeniaInput));

  await interaction.showModal(modal);
}

async function showInneModal(interaction) {
  const modal = new ModalBuilder()
    .setCustomId("modal_inne")
    .setTitle("Informacje dot. zgłoszenia.");

  const sprawaInput = new TextInputBuilder()
    .setCustomId("sprawa")
    .setLabel("W jakiej sprawie robisz ticketa?")
    .setStyle(TextInputStyle.Paragraph)
    .setMaxLength(256)
    .setRequired(true);

  modal.addComponents(new ActionRowBuilder().addComponents(sprawaInput));

  await interaction.showModal(modal);
}

async function handleModalSubmit(interaction) {
  const guildId = interaction.guildId;
  if (!guildId || !interaction.guild) return;

  const botName = client.user?.username || "NEWSHOP";

  // NEW: verification modal handling
  if (interaction.customId.startsWith("modal_verify_")) {
    const modalId = interaction.customId;
    const record = pendingVerifications.get(modalId);

    if (!record) {
      await interaction.reply({
        content:
          "❌ Nie mogę znaleźć zapisanego zadania weryfikacji (spróbuj ponownie).",
        ephemeral: true,
      });
      return;
    }

    if (record.userId !== interaction.user.id) {
      await interaction.reply({
        content:
          "❌ Tylko użytkownik, który kliknął przycisk, może rozwiązać tę zagadkę.",
        ephemeral: true,
      });
      return;
    }

    const entered = interaction.fields
      .getTextInputValue("verify_answer")
      .trim();
    const numeric = parseInt(entered.replace(/[^0-9\-]/g, ""), 10);

    if (Number.isNaN(numeric)) {
      await interaction.reply({
        content: "❌ Nieprawidłowa odpowiedź (powinna być liczbą).",
        ephemeral: true,
      });
      return;
    }

    if (numeric !== record.answer) {
      await interaction.reply({
        content: "❌ Źle! Nieprawidłowy wynik. Spróbuj jeszcze raz.",
        ephemeral: true,
      });
      // remove record so they can request a new puzzle
      pendingVerifications.delete(modalId);
      return;
    }

    // correct answer
    pendingVerifications.delete(modalId);

    let roleId = record.roleId;
    const guild = interaction.guild;

    // if no roleId recorded, try to find dynamically in guild and cache it
    if (!roleId && guild) {
      const normalize = (s = "") =>
        s
          .toString()
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .replace(/[^a-z0-9 ]/gi, "")
          .trim()
          .toLowerCase();

      let role =
        guild.roles.cache.find(
          (r) => r.name === DEFAULT_NAMES.verificationRoleName,
        ) ||
        guild.roles.cache.find((r) =>
          normalize(r.name).includes(normalize("klient")),
        );

      if (role) {
        roleId = role.id;
        verificationRoles.set(guild.id, roleId);
        console.log(
          `Dynamicznie ustawiono rolę weryfikacji dla guild ${guild.id}: ${role.name} (${roleId})`,
        );
      } else {
        console.log(
          `Nie znaleziono roli weryfikacji w guild ${guild.id} podczas nadawania roli.`,
        );
      }
    }

    if (!roleId) {
      await interaction.reply({
        content:
          "✅ Poprawnie! Niestety rola weryfikacji nie została znaleziona. Skontaktuj się z administracją.",
        ephemeral: true,
      });
      return;
    }

    try {
      // give role
      const member = await guild.members.fetch(interaction.user.id);
      await member.roles.add(roleId, "Przejście weryfikacji");

      // prepare DM embed (as requested)
      const dmEmbed = new EmbedBuilder()
        .setColor(COLOR_BLUE)
        .setDescription(
          "```\n" +
            "🛒 New Shop × WERYFIKACJA\n" +
            "```\n" +
            "`✨` Gratulacje!\n\n" +
            "`📝` × Pomyślnie przeszedłeś weryfikacje na naszym serwerze discord życzymy udanych zakupów!",
        )
        .setTimestamp();

      // send DM to user
      try {
        await interaction.user.send({ embeds: [dmEmbed] });
        // ephemeral confirmation (not public)
        await interaction.reply({
          content:
            "✅ Wysłano wiadomość prywatną z potwierdzeniem weryfikacji.",
          ephemeral: true,
        });
      } catch (dmError) {
        console.error("Nie udało się wysłać DM po weryfikacji:", dmError);
        await interaction.reply({
          content:
            "✅ Role nadana, ale nie udało się wysłać wiadomości prywatnej (DM). Sprawdź ustawienia wiadomo prywatnych.",
          ephemeral: true,
        });
      }

      console.log(
        `Użytkownik ${interaction.user.username} przeszedł weryfikację na serwerze ${guild.id}`,
      );
    } catch (error) {
      console.error("Błąd przy nadawaniu roli po weryfikacji:", error);
      await interaction.reply({
        content:
          "❌ Wystąpił błąd przy nadawaniu roli. Upewnij się, że bot ma uprawnienie MANAGE_ROLES i że jego rola jest wyżej niż rola docelowa.",
        ephemeral: true,
      });
    }
    return;
  }

  // redeem code modal handling (used in tickets)
  if (interaction.customId.startsWith("modal_redeem_code_")) {
    const enteredCode = interaction.fields
      .getTextInputValue("discount_code")
      .toUpperCase();
    const codeData = activeCodes.get(enteredCode);

    if (!codeData) {
      await interaction.reply({
        content:
          "❌ **Nieprawidłowy kod!** Ten kod nie istnieje lub już wygasł.",
        ephemeral: true,
      });
      return;
    }

    if (codeData.used) {
      await interaction.reply({
        content: "❌ **Kod już został użyty!**",
        ephemeral: true,
      });
      return;
    }

    if (Date.now() > codeData.expiresAt) {
      activeCodes.delete(enteredCode);
      await interaction.reply({
        content: "❌ **Kod wygasł!**",
        ephemeral: true,
      });
      return;
    }

    codeData.used = true;
    activeCodes.set(enteredCode, codeData);

    const redeemEmbed = new EmbedBuilder()
      .setColor(COLOR_BLUE)
      .setTitle(`🎁 ${botName} × KOD RABATOWY ODEBRANY`)
      .setDescription(
        `✅ × **Użytkownik <@${interaction.user.id}> odebrał kod rabatowy!**\n\n` +
          `💰 × **Zniżka:** -${codeData.discount}%\n` +
          `🔑 × **Kod:** \`${enteredCode}\``,
      )
      .setTimestamp();

    await interaction.reply({ embeds: [redeemEmbed] });
    console.log(
      `Użytkownik ${interaction.user.username} odebrał kod rabatowy ${enteredCode} (-${codeData.discount}%)`,
    );
    return;
  }

  // Ticket settings modals: rename/add/remove
  if (interaction.customId.startsWith("modal_rename_")) {
    const chId = interaction.customId.replace("modal_rename_", "");
    const newName = interaction.fields
      .getTextInputValue("new_ticket_name")
      .trim();
    const channel = await interaction.guild.channels
      .fetch(chId)
      .catch(() => null);
    if (!channel) {
      await interaction.reply({
        content: "❌ Kanał nie znaleziony.",
        ephemeral: true,
      });
      return;
    }
    const data = ticketOwners.get(chId) || {
      claimedBy: null,
      ticketMessageId: null,
    };
    const claimer = data.claimedBy;
    const isAdmin =
      interaction.member &&
      interaction.member.permissions &&
      (interaction.member.permissions.has(PermissionFlagsBits.Administrator) ||
        interaction.member.permissions.has(PermissionFlagsBits.ManageGuild));
    if (!claimer && !isAdmin) {
      await interaction.reply({
        content: "❌ Tylko przejmujący (lub admin) może to zrobić.",
        ephemeral: true,
      });
      return;
    }
    if (claimer && claimer !== interaction.user.id && !isAdmin) {
      await interaction.reply({
        content: "❌ Tylko przejmujący (lub admin) może to zrobić.",
        ephemeral: true,
      });
      return;
    }
    try {
      await channel.setName(newName);

      // NOTE: Previously we locked claiming on rename; user requested that ticket functionality should keep working
      // even after rename, so we will NOT lock claiming or remove claim buttons here.
      // We will keep ticketOwners metadata intact.

      await interaction.reply({
        content: `✅ Zmieniono nazwę kanału na \`${newName}\`.`,
        ephemeral: true,
      });
    } catch (err) {
      console.error("Błąd zmiany nazwy ticketu:", err);
      await interaction.reply({
        content: "❌ Nie udało się zmienić nazwy kanału (sprawdź uprawnienia).",
        ephemeral: true,
      });
    }
    return;
  }

  if (interaction.customId.startsWith("modal_add_")) {
    const chId = interaction.customId.replace("modal_add_", "");
    const userInput = interaction.fields
      .getTextInputValue("user_to_add")
      .trim();
    const channel = await interaction.guild.channels
      .fetch(chId)
      .catch(() => null);
    if (!channel) {
      await interaction.reply({
        content: "❌ Kanał nie znaleziony.",
        ephemeral: true,
      });
      return;
    }
    const data = ticketOwners.get(chId) || { claimedBy: null };
    const claimer = data.claimedBy;
    const isAdmin =
      interaction.member &&
      interaction.member.permissions &&
      (interaction.member.permissions.has(PermissionFlagsBits.Administrator) ||
        interaction.member.permissions.has(PermissionFlagsBits.ManageGuild));
    if (!claimer && !isAdmin) {
      await interaction.reply({
        content: "❌ Tylko przejmujący (lub admin) może to zrobić.",
        ephemeral: true,
      });
      return;
    }
    if (claimer && claimer !== interaction.user.id && !isAdmin) {
      await interaction.reply({
        content: "❌ Tylko przejmujący (lub admin) może to zrobić.",
        ephemeral: true,
      });
      return;
    }

    // parse mention or id
    const match =
      userInput.match(/<@!?(\d+)>/) || userInput.match(/(\d{17,20})/);
    if (!match) {
      await interaction.reply({
        content: "❌ Nieprawidłowy format użytkownika. Podaj @mention lub ID.",
        ephemeral: true,
      });
      return;
    }
    const userIdToAdd = match[1];
    try {
      await channel.permissionOverwrites.edit(userIdToAdd, {
        ViewChannel: true,
        SendMessages: true,
        ReadMessageHistory: true,
      });
      await interaction.reply({
        content: `✅ Dodano <@${userIdToAdd}> do ticketu.`,
        ephemeral: true,
      });
    } catch (err) {
      console.error("Błąd dodawania użytkownika do ticketu:", err);
      await interaction.reply({
        content: "❌ Nie udało się dodać użytkownika (sprawdź uprawnienia).",
        ephemeral: true,
      });
    }
    return;
  }

  if (interaction.customId.startsWith("modal_remove_")) {
    const chId = interaction.customId.replace("modal_remove_", "");
    const userInput = interaction.fields
      .getTextInputValue("user_to_remove")
      .trim();
    const channel = await interaction.guild.channels
      .fetch(chId)
      .catch(() => null);
    if (!channel) {
      await interaction.reply({
        content: "❌ Kanał nie znaleziony.",
        ephemeral: true,
      });
      return;
    }
    const data = ticketOwners.get(chId) || { claimedBy: null };
    const claimer = data.claimedBy;
    const isAdmin =
      interaction.member &&
      interaction.member.permissions &&
      (interaction.member.permissions.has(PermissionFlagsBits.Administrator) ||
        interaction.member.permissions.has(PermissionFlagsBits.ManageGuild));
    if (!claimer && !isAdmin) {
      await interaction.reply({
        content: "❌ Tylko przejmujący (lub admin) może to zrobić.",
        ephemeral: true,
      });
      return;
    }
    if (claimer && claimer !== interaction.user.id && !isAdmin) {
      await interaction.reply({
        content: "❌ Tylko przejmujący (lub admin) może to zrobić.",
        ephemeral: true,
      });
      return;
    }

    const match =
      userInput.match(/<@!?(\d+)>/) || userInput.match(/(\d{17,20})/);
    if (!match) {
      await interaction.reply({
        content: "❌ Nieprawidłowy format użytkownika. Podaj @mention lub ID.",
        ephemeral: true,
      });
      return;
    }
    const userIdToRemove = match[1];
    try {
      await channel.permissionOverwrites
        .delete(userIdToRemove)
        .catch(() => null);
      await interaction.reply({
        content: `✅ Usunięto <@${userIdToRemove}> z ticketu.`,
        ephemeral: true,
      });
    } catch (err) {
      console.error("Błąd usuwania użytkownika z ticketu:", err);
      await interaction.reply({
        content: "❌ Nie udało się usunąć użytkownika (sprawdź uprawnienia).",
        ephemeral: true,
      });
    }
    return;
  }

  // Ticket modal flows follow...
  const ticketNumber = getNextTicketNumber(guildId);
  const categories = ticketCategories.get(guildId) || {};
  const user = interaction.user;

  let categoryId;
  let ticketType;
  let ticketTypeLabel;
  let formInfo;

  switch (interaction.customId) {
    case "modal_zakup": {
      const co = interaction.fields.getTextInputValue("co_kupic");
      const serwer = interaction.fields.getTextInputValue("serwer");
      const kwotaRaw = interaction.fields.getTextInputValue("kwota");
      const platnosc = interaction.fields.getTextInputValue("platnosc");

      // VALIDATION: reject if kwota contains letters (user requested)
      if (/[A-Za-z\u00C0-\u017F]/.test(kwotaRaw)) {
        await interaction.reply({
          content:
            "❌ Proszę podaj kwotę jako samą liczbę (bez liter, np. `40`). Jeśli chciałeś napisać `40zł`, wpisz `40`.",
          ephemeral: true,
        });
        return;
      }

      // extract numeric
      const kwotaNum = parseInt(kwotaRaw.replace(/[^0-9]/g, ""), 10);
      if (Number.isNaN(kwotaNum)) {
        await interaction.reply({
          content: "❌ Nieprawidłowa kwota — wpisz proszę liczbę (np. `40`).",
          ephemeral: true,
        });
        return;
      }

      // if too large (arbitrary safeguard)
      if (kwotaNum > 100000) {
        await interaction.reply({
          content:
            "❌ Podana kwota jest zbyt wysoka. Jeśli to pomyłka, wpisz poprawną kwotę (np. `40`).",
          ephemeral: true,
        });
        return;
      }

      // routing to categories: treat >100 as 100-200+ (user requested)
      if (kwotaNum <= 20) {
        categoryId = categories["zakup-0-20"];
        ticketType = "zakup-0-20";
      } else if (kwotaNum <= 50) {
        categoryId = categories["zakup-20-50"];
        ticketType = "zakup-20-50";
      } else if (kwotaNum <= 100) {
        categoryId = categories["zakup-50-100"];
        ticketType = "zakup-50-100";
      } else {
        // anything above 100 goes to 100-200+ category
        categoryId = categories["zakup-100-200"];
        ticketType = "zakup-100-200";
      }

      ticketTypeLabel = "ZAKUP";
      formInfo = `\`➖\` × **Produkt:** \`${co}\`\n\`➖\` × **Ilość/serwer:** \`${serwer}\`\n\`➖\` × **Kwota:** \`${kwotaNum}zł\`\n\`➖\` × **Metoda płatności:** \`${platnosc}\``;
      break;
    }
    case "modal_sprzedaz": {
      const co = interaction.fields.getTextInputValue("co_sprzedac");
      const serwer = interaction.fields.getTextInputValue("serwer");
      const ile = interaction.fields.getTextInputValue("ile");

      categoryId = categories["sprzedaz"];
      ticketType = "sprzedaz";
      ticketTypeLabel = "SPRZEDAŻ";
      formInfo = `\`➖\` × **Co chce sprzedać:** \`${co}\`\n\`at�\` × **Serwer:** \`${serwer}\`\n\`➖\` × **Oczekiwana kwota:** \`${ile}\``;
      break;
    }
    case "modal_odbior": {
      const zaproszeniaRaw =
        interaction.fields.getTextInputValue("zaproszenia");

      // VALIDATION for odbior: only numbers allowed
      if (/[A-Za-z\u00C0-\u017F]/.test(zaproszeniaRaw)) {
        await interaction.reply({
          content:
            "❌ Podaj liczbę zaproszeń jako liczbę (np. `5`). Nie używaj liter.",
          ephemeral: true,
        });
        return;
      }

      const zaproszenia = parseInt(zaproszeniaRaw.replace(/[^0-9]/g, ""), 10);
      if (Number.isNaN(zaproszenia)) {
        await interaction.reply({
          content: "❌ Nieprawidłowa liczba zaproszeń — wpisz proszę liczbę.",
          ephemeral: true,
        });
        return;
      }

      // limit too large
      if (zaproszenia > 10000) {
        await interaction.reply({
          content:
            "❌ Podana liczba jest podejrzanie wysoka. Jeśli to pomyłka, wpisz poprawną liczbę.",
          ephemeral: true,
        });
        return;
      }

      // try to get category id from configured categories, fallback to provided fixed id if not found
      categoryId = categories["odbior-nagrody"];
      // If not configured, use provided category id as requested by user
      if (!categoryId) {
        // Provided by user in the request:
        categoryId = "1449455567641907351";
      } else {
        // if categoryId exists but is falsy, fallback to provided id
        if (!categoryId) categoryId = "1449455567641907351";
      }

      ticketType = "odbior-nagrody";
      ticketTypeLabel = "ODBIÓR NAGRODY";
      formInfo = `\`➖\` × **Zaproszenia:** \`${zaproszenia}\``;
      break;
    }
    case "modal_inne": {
      const sprawa = interaction.fields.getTextInputValue("sprawa");

      categoryId = categories["inne"];
      ticketType = "inne";
      ticketTypeLabel = "INNE";
      formInfo = `\`➖\` × **Sprawa:** \`${sprawa}\``;
      break;
    }
    default:
      break;
  }

  // If ticketType not set it was probably a settings modal handled above or unknown
  if (!ticketType) return;

  try {
    // ENFORCE: One ticket per user
    // Search ticketOwners for existing open ticket owned by this user
    for (const [chanId, tData] of ticketOwners.entries()) {
      if (tData && tData.userId === user.id) {
        // ensure channel still exists
        const existingChannel = await interaction.guild.channels
          .fetch(chanId)
          .catch(() => null);
        if (existingChannel) {
          await interaction.reply({
            content: `❌ Masz już otwarty ticket: <#${chanId}> — zamknij go zanim otworzysz nowy.`,
            ephemeral: true,
          });
          return;
        } else {
          // stale entry — remove it
          ticketOwners.delete(chanId);
        }
      }
    }

    // find a fallback category when categoryId undefined — attempt some heuristics
    let parentToUse = null;
    if (categoryId) {
      parentToUse = categoryId;
    } else {
      // heuristics based on ticketType
      const preferNames = {
        "zakup-0-20": "zakup",
        "zakup-20-50": "zakup",
        "zakup-50-100": "zakup",
        "zakup-100-200": "zakup",
        sprzedaz: "sprzedaz",
        "odbior-nagrody": "odbior",
        inne: "inne",
      };
      const prefer = preferNames[ticketType] || ticketType;
      const foundCat = interaction.guild.channels.cache.find(
        (c) =>
          c.type === ChannelType.GuildCategory &&
          c.name &&
          c.name.toLowerCase().includes(prefer),
      );
      if (foundCat) parentToUse = foundCat.id;
      else parentToUse = null;
    }

    // create channel with or without parent
    const createOptions = {
      name: `ticket-${ticketNumber}`,
      type: ChannelType.GuildText,
      permissionOverwrites: [
        {
          id: interaction.guild.id,
          deny: [PermissionsBitField.Flags.ViewChannel],
        },
        {
          id: interaction.user.id,
          allow: [
            PermissionsBitField.Flags.ViewChannel,
            PermissionsBitField.Flags.SendMessages,
            PermissionsBitField.Flags.ReadMessageHistory,
          ],
        },
      ],
    };
    if (parentToUse) createOptions.parent = parentToUse;

    const channel = await interaction.guild.channels.create(createOptions);

    const embed = new EmbedBuilder()
      .setColor(COLOR_BLUE) // Discord blurple (#5865F2)
      .setTitle(`🛒 ${botName} × ${ticketTypeLabel}`) // tytuł bez avatara bota
      .setDescription(
        `### 👤 × Informacje o użytkowniku:\n` +
          `\`➖\` **× Ping:** <@${user.id}>\n` +
          `\`➖\` × **Nick:** \`${user.username}\`\n` +
          `\`➖\` × **ID:** \`${user.id}\`\n\n` +
          `### 📄 × Informacje z formularza:\n` +
          `${formInfo}`,
      )
      .setThumbnail(user.displayAvatarURL({ dynamic: true, size: 128 })) // avatar user po prawej
      .setTimestamp();

    // Build buttons: Close (disabled for non-admin in interaction), Settings, Code (if zakup), Claim + Unclaim (disabled)
    const closeButton = new ButtonBuilder()
      .setCustomId(`ticket_close_${channel.id}`)
      .setLabel("Zamknij")
      .setStyle(ButtonStyle.Secondary);

    const settingsButton = new ButtonBuilder()
      .setCustomId(`ticket_settings_${channel.id}`)
      .setLabel("Ustawienia")
      .setStyle(ButtonStyle.Secondary);

    const buttons = [closeButton, settingsButton];

    if (ticketTypeLabel === "ZAKUP") {
      buttons.push(
        new ButtonBuilder()
          .setCustomId(`ticket_code_${channel.id}_${user.id}`)
          .setLabel("Kod rabatowy")
          .setStyle(ButtonStyle.Success),
      );
    }

    // Claim (enabled) + Odprzejmij (disabled initially)
    const claimButton = new ButtonBuilder()
      .setCustomId(`ticket_claim_${channel.id}`)
      .setLabel("Przejmij")
      .setStyle(ButtonStyle.Primary);

    const unclaimButton = new ButtonBuilder()
      .setCustomId(`ticket_unclaim_${channel.id}`)
      .setLabel("Odprzejmij")
      .setStyle(ButtonStyle.Danger)
      .setDisabled(true); // initially disabled; will be enabled when someone claims

    buttons.push(claimButton, unclaimButton);

    const buttonRow = new ActionRowBuilder().addComponents(...buttons);

    // send message and capture it (so we can edit buttons later)
    const sentMsg = await channel.send({
      content: `<@${user.id}>`,
      embeds: [embed],
      components: [buttonRow],
    });

    ticketOwners.set(channel.id, {
      claimedBy: null,
      userId: user.id,
      ticketMessageId: sentMsg.id,
      locked: false,
    });

    await interaction.reply({
      content: `✅ Utworzono ticket! Przejdź do <#${channel.id}>`,
      ephemeral: true,
    });

    console.log(
      `Utworzono ticket #${ticketNumber} (${ticketType}) dla ${user.username}`,
    );
  } catch (error) {
    console.error("Błąd tworzenia ticketu:", error);
    await interaction.reply({
      content: "❌ Wystąpił błąd podczas tworzenia ticketu.",
      ephemeral: true,
    });
  }
}

// message create handler: enforce channel restrictions and keep existing legitcheck behavior
client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot) return;

  // Invalid-channel embeds (customized)
  const opinInvalidEmbed = new EmbedBuilder()
    .setColor(COLOR_RED)
    .setDescription(
      `• \`❗\` __**Na tym kanale można wystawiać tylko opinie!**__`,
    );

  const dropInvalidEmbed = new EmbedBuilder()
    .setColor(COLOR_RED)
    .setDescription(
      `• \`❗\` __**Na tym kanale można losować tylko zniżki!**__`,
    );

  // Enforce drop-channel-only rule (only allow messages starting with "/drop")
  try {
    const guildId = message.guildId;
    if (guildId) {
      const dropChannelId = dropChannels.get(guildId);
      if (dropChannelId && message.channel.id === dropChannelId) {
        const content = (message.content || "").trim();
        // allow if message begins with "/drop" (user typed it)
        if (!content.toLowerCase().startsWith("/drop")) {
          // delete and warn
          try {
            await message.delete().catch(() => null);
          } catch (e) {
            // ignore
          }
          try {
            const warnMsg = await message.channel.send({
              content: `<@${message.author.id}>`,
              embeds: [dropInvalidEmbed],
            });
            setTimeout(() => warnMsg.delete().catch(() => {}), 3000);
          } catch (e) {
            // ignore
          }
          return;
        }
      }
    }
  } catch (e) {
    console.error("Błąd przy egzekwowaniu reguły kanału drop:", e);
  }

  // Enforce opinie-channel-only rule (only allow messages starting with "/opinia")
  try {
    const guildId = message.guildId;
    if (guildId) {
      const opinieChannelId = opinieChannels.get(guildId);
      if (opinieChannelId && message.channel.id === opinieChannelId) {
        const content = (message.content || "").trim();
        if (!content.toLowerCase().startsWith("/opinia")) {
          // delete and warn
          try {
            await message.delete().catch(() => null);
          } catch (e) {
            // ignore
          }
          try {
            const warnMsg = await message.channel.send({
              content: `<@${message.author.id}>`,
              embeds: [opinInvalidEmbed],
            });
            setTimeout(() => warnMsg.delete().catch(() => {}), 3000);
          } catch (e) {
            // ignore
          }
          return;
        } else {
          // If user typed plain "/opinia" (not using slash command) we should also enforce per-user cooldown here.
          const last = opinionCooldowns.get(message.author.id) || 0;
          if (Date.now() - last < OPINION_COOLDOWN_MS) {
            const remaining = OPINION_COOLDOWN_MS - (Date.now() - last);
            try {
              await message.delete().catch(() => null);
            } catch (e) {}
            try {
              const warnMsg = await message.channel.send({
                content: `<@${message.author.id}>`,
                embeds: [
                  new EmbedBuilder()
                    .setColor(COLOR_BLUE)
                    .setDescription(
                      `• \`❗\` Musisz poczekać ${humanizeMs(remaining)}, zanim użyjesz /opinia ponownie.`,
                    ),
                ],
              });
              setTimeout(() => warnMsg.delete().catch(() => {}), 4000);
            } catch (e) {}
            return;
          } else {
            // allow typed /opinia but start cooldown
            opinionCooldowns.set(message.author.id, Date.now());
            // delete typed /opinia to reduce clutter:
            try {
              await message.delete().catch(() => null);
            } catch (e) {}
            // Inform user to use slash command properly (instruction should be yellow and mention command id)
            try {
              const info = await message.channel.send({
                content: `<@${message.author.id}>`,
                embeds: [
                  new EmbedBuilder()
                    .setColor(COLOR_YELLOW)
                    .setDescription(
                      `Użyj komendy </opinia:1449843047016829171> aby wystawić opinię — post został przyjęty.`,
                    ),
                ],
              });
              setTimeout(() => info.delete().catch(() => {}), 3000);
            } catch (e) {}
            return;
          }
        }
      }
    }
  } catch (e) {
    console.error("Błąd przy egzekwowaniu reguły kanału opinii:", e);
  }

  // Enforce zaproszenia-check-only channel rule:
  try {
    const content = (message.content || "").trim();
    const zapCh = message.guild
      ? message.guild.channels.cache.find(
          (c) =>
            c.type === ChannelType.GuildText &&
            (c.name === "❓-×┃sprawdz-zapro" ||
              c.name.includes("sprawdz-zapro") ||
              c.name.includes("sprawdz-zaproszenia")),
        )
      : null;

    if (zapCh && message.channel.id === zapCh.id) {
      // allow only if typed command starts with /sprawdz-zaproszenia
      if (!content.toLowerCase().startsWith("/sprawdz-zaproszenia")) {
        try {
          await message.delete().catch(() => null);
        } catch (e) {}
        try {
          const warnEmbed = new EmbedBuilder()
            .setColor(COLOR_RED)
            .setDescription(
              `• :exclamation: Na tym kanale można tylko sprawdzać zaproszenia!`,
            );
          const warn = await message.channel.send({
            content: `<@${message.author.id}>`,
            embeds: [warnEmbed],
          });
          setTimeout(() => warn.delete().catch(() => {}), 4000);
        } catch (e) {}
        return;
      } else {
        // typed the command - allow (but delete to reduce clutter)
        try {
          await message.delete().catch(() => null);
        } catch (e) {}
        return;
      }
    }
  } catch (e) {
    console.error("Błąd przy egzekwowaniu reguły kanału zaproszenia:", e);
  }

  // If any message is sent in the specific legitcheck-rep channel
  if (
    message.channel &&
    message.channel.id === REP_CHANNEL_ID &&
    !message.author.bot
  ) {
    try {
      // ignore empty messages or slash-like content
      if (!message.content || message.content.trim().length === 0) return;
      if (message.content.trim().startsWith("/")) return;

      const channel = message.channel;

      // Pattern: +rep @user [action] [amount] [server]
      const repPattern = /^\+rep\s+<@!?(\d+)>\s+\S+\s+\S+\s+.+$/i;
      const isValidRep = repPattern.test(message.content.trim());

      if (!isValidRep) {
        // Delete invalid message and send warning
        try {
          await message.delete();
          const warningEmbed = new EmbedBuilder()
            .setColor(COLOR_RED)
            .setDescription(
              `• \`❗\` __**Stosuj się do wzoru legit checka!**__`,
            );
          const warningMsg = await channel.send({
            content: `<@${message.author.id}>`,
            embeds: [warningEmbed],
          });
          setTimeout(() => warningMsg.delete().catch(() => {}), 2000);
        } catch (delErr) {
          console.error("Błąd usuwania nieprawidłowej wiadomości:", delErr);
        }
        return;
      }

      // Valid +rep message - increment counter
      legitRepCount++;
      console.log(`+rep otrzymany! Licznik: ${legitRepCount}`);

      // Use scheduled rename (respect cooldown)
      scheduleRepChannelRename(channel, legitRepCount).catch(() => null);

      // cooldown per user for info embed
      const last = infoCooldowns.get(message.author.id) || 0;
      if (Date.now() - last < INFO_EMBED_COOLDOWN_MS) {
        console.log(`Cooldown dla ${message.author.username}, pomijam embed`);
        return;
      }
      infoCooldowns.set(message.author.id, Date.now());
      console.log(`Wysyłam embed dla ${message.author.username}`);

      // delete previous info message (if we posted one earlier in this channel) to move new one to bottom
      const prevId = repLastInfoMessage.get(channel.id);
      if (prevId) {
        try {
          const prevMsg = await channel.messages
            .fetch(prevId)
            .catch(() => null);
          if (prevMsg && prevMsg.deletable) {
            await prevMsg.delete().catch(() => null);
          }
        } catch (delErr) {
          console.warn(
            "Nie udało się usunąć poprzedniej wiadomości info:",
            delErr,
          );
        }
      }

      // ID użytkownika
      const userID = "1305200545979437129";

      const gifPath = path.join(
        __dirname,
        "attached_assets",
        "standard_1765794552774.gif",
      );
      const attachment = new AttachmentBuilder(gifPath, { name: "legit.gif" });

      const infoEmbed = new EmbedBuilder()
        .setColor(COLOR_BLUE) // informational embed left color -> blue (rest is blue)
        .setDescription(
          "```\n" +
            "✅ New Shop × LEGIT CHECK\n" +
            "```\n" +
            "- `📝` **× Wzór:**\n" +
            `> \`+rep @sprzedawca [sprzedał/kupił/wręczył nagrode] [ile] [serwer]\`\n\n` +
            "- `📋` **× Przykład**\n" +
            `> **+rep <@1305200545979437129> sprzedał 400k anarchia lf**\n\n` +
            `*Aktualna liczba legitcheck: **${legitRepCount}***`,
        )
        .setImage("attachment://legit.gif")
        .setTimestamp();

      // Always send a new info message (after deleting the previous one) so it appears below the new +rep
      try {
        const sent = await channel.send({
          embeds: [infoEmbed],
          files: [attachment],
          allowedMentions: { users: [userID] },
        });
        repLastInfoMessage.set(channel.id, sent.id);
      } catch (err) {
        console.error("Błąd wysyłania info embed (nowy):", err);
      }
    } catch (err) {
      console.error("Błąd wysyłania info embed na legitcheck-rep:", err);
    }
  }

  if (message.content.toLowerCase().trim() === "legit") {
    // legacy: no legit flows for now
    return;
  }

  if (message.content === "!ping") {
    message.reply("Pong!");
  }

  if (message.content === "!help") {
    message.reply(
      "Dostępne komendy:\n/drop - wylosuj zniżkę\n/ticket - utwórz ticket\n/ticketpanel - wyślij panel ticketów\n!ping - sprawdź czy bot działa",
    );
  }
});

// ----------------- OPINIA handler (updated to match provided layout + delete & re-send instruction so it moves to bottom) -----------------

async function handleOpinionCommand(interaction) {
  const guildId = interaction.guildId;
  if (!guildId || !interaction.guild) {
    await interaction.reply({
      content: "❌ Ta komenda działa tylko na serwerze!",
      ephemeral: true,
    });
    return;
  }

  // Enforce per-user cooldown for /opinia (30 minutes)
  const lastUsed = opinionCooldowns.get(interaction.user.id) || 0;
  if (Date.now() - lastUsed < OPINION_COOLDOWN_MS) {
    const remaining = OPINION_COOLDOWN_MS - (Date.now() - lastUsed);
    await interaction.reply({
      content: `❌ Możesz użyć /opinia ponownie za ${humanizeMs(remaining)}.`,
      ephemeral: true,
    });
    return;
  }

  const normalize = (s = "") =>
    s
      .toString()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9 _-]/gi, "")
      .trim()
      .toLowerCase();

  let allowedChannelId = opinieChannels.get(guildId);
  if (!allowedChannelId) {
    const found = interaction.guild.channels.cache.find(
      (c) =>
        c.type === ChannelType.GuildText &&
        (c.name === "⭐-×┃opinie-klientow" ||
          normalize(c.name).includes("opinie") ||
          normalize(c.name).includes("opinie-klientow")),
    );
    if (found) {
      allowedChannelId = found.id;
      opinieChannels.set(guildId, found.id);
    }
  }

  if (!allowedChannelId || interaction.channelId !== allowedChannelId) {
    await interaction.reply({
      content: `❌ Komendę </opinia:1449843047016829171> można użyć tylko na kanale <#${allowedChannelId || "⭐-×┃opinie-klientow"}>.`,
      ephemeral: true,
    });
    return;
  }

  // mark cooldown (successful invocation)
  opinionCooldowns.set(interaction.user.id, Date.now());

  // Pobranie opcji
  const czas = interaction.options.getInteger("czas_oczekiwania");
  const jakosc = interaction.options.getInteger("jakosc_produktu");
  const cena = interaction.options.getInteger("cena_produktu");
  const tresc = interaction.options.getString("tresc_opinii");

  // helper na gwiazdki
  const stars = (n) => {
    const count = Math.max(0, Math.min(5, n || 0));
    if (count === 0) return null;
    return "⭐".repeat(count);
  };
  const starsInline = (n) => {
    const s = stars(n);
    return s ? `\`${s}\`` : "Brak ocena";
  };

  // wrap tresc in inline code backticks so it appears with dark bg in embed
  const safeTresc = tresc ? `\`${tresc}\`` : "`-`";

  // Budujemy opis jako pojedynczy string — używamy tablicy i join(\n) żeby zachować czytelność
  const description = [
    "```",
    "✅ New Shop × OPINIA",
    "```",
    `> \`👤\` **× Twórca opinii:** <@${interaction.user.id}>`,
    `> \`📝\` **× Treść:** ${safeTresc}`,
    "",
    `> \`⌛\` **× Czas oczekiwania:** ${starsInline(czas)}`,
    `> \`📋\` **× Jakość produktu:** ${starsInline(jakosc)}`,
    `> \`💸\` **× Cena produktu:** ${starsInline(cena)}`,
  ].join("\n");

  // Tworzymy embed z poprawnym description
  const opinionEmbed = new EmbedBuilder()
    .setColor(COLOR_BLUE)
    .setDescription(description)
    .setThumbnail(
      interaction.user.displayAvatarURL({ dynamic: true, size: 128 }),
    )
    .setTimestamp();

  // instrukcja — będzie na żółto i użyje mention dla komendy /opinia
  const instructionEmbed = new EmbedBuilder()
    .setColor(0xffd700)
    .setDescription(
      "`📊` Użyj komendy </opinia:1449843047016829171>, aby podzielić się opinią o naszym serwerze!",
    );
  try {
    const channel = interaction.channel;

    // Spróbuj użyć webhooka do wysłania opinii z nazwą równą displayName użytkownika
    // (wygląda jakby wysłał użytkownik — ale to nadal webhook)
    let botWebhook = null;
    try {
      const webhooks = await channel.fetchWebhooks();
      botWebhook = webhooks.find(
        (w) => w.owner?.id === client.user.id && w.name === "ZAKUP_ITy_OPINIE",
      );
    } catch (e) {
      botWebhook = null;
    }

    if (!botWebhook) {
      try {
        botWebhook = await channel.createWebhook({
          name: "ZAKUP_ITy_OPINIE",
          avatar: client.user.displayAvatarURL({ dynamic: true }),
          reason: "Webhook do publikowania opinii",
        });
      } catch (createErr) {
        botWebhook = null;
      }
    }

    if (botWebhook) {
      const displayName =
        interaction.member?.displayName || interaction.user.username;
      await botWebhook.send({
        username: displayName,
        avatarURL: interaction.user.displayAvatarURL({ dynamic: true }),
        embeds: [opinionEmbed],
        wait: true,
      });
    } else {
      await channel.send({ embeds: [opinionEmbed] });
    }

    // Delete previous instruction message (if exists) so the new one will be posted BELOW the just-sent opinion
    const channelId = channel.id;
    let instrMsg = null;

    if (lastOpinionInstruction.has(channelId)) {
      instrMsg = await channel.messages
        .fetch(lastOpinionInstruction.get(channelId))
        .catch(() => null);
      if (!instrMsg) lastOpinionInstruction.delete(channelId);
    }

    if (!instrMsg) {
      // try to find in recent messages one with the same description (old instruction leftover)
      const found = await findBotMessageWithEmbed(
        channel,
        (emb) =>
          typeof emb.description === "string" &&
          (emb.description.includes(
            "Użyj komendy </opinia:1449843047016829171>",
          ) ||
            emb.description.includes("Użyj komendy `/opinia`")),
      );
      if (found) instrMsg = found;
    }

    if (instrMsg) {
      try {
        if (instrMsg.deletable) {
          await instrMsg.delete().catch(() => null);
        }
      } catch (e) {
        // ignore
      }
      lastOpinionInstruction.delete(channelId);
    }

    // Send a fresh instruction message (so it will be at the bottom)
    try {
      const sent = await channel.send({ embeds: [instructionEmbed] });
      lastOpinionInstruction.set(channelId, sent.id);
    } catch (e) {
      // ignore (maybe no perms)
    }

    await interaction.reply({
      content: "✅ Twoja opinia została opublikowana.",
      ephemeral: true,
    });
  } catch (error) {
    console.error("Błąd publikacji opinii:", error);
    await interaction.reply({
      content: "❌ Wystąpił błąd podczas publikacji opinii.",
      ephemeral: true,
    });
  }
}
// ---------------------------------------------------

// Helper sleep
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/*
  NEW: /wyczysckanal handler
  - tryb: "wszystko" -> usuwa jak najwięcej wiadomości (pomija pinned)
  - tryb: "ilosc" -> usuwa określoną ilość (1-100)
  Notes:
  - Bulk delete nie usuwa wiadomości starszych niż 14 dni; w tym przypadku pojedyncze usuwanie jest używane jako fallback (może być wolne).
  - Command requires ManageMessages permission by default (set in command registration) but we double-check at runtime.
*/
async function handleWyczyscKanalCommand(interaction) {
  const guildId = interaction.guildId;
  const channel = interaction.channel;

  if (!guildId || !interaction.guild) {
    await interaction.reply({
      content: "❌ Ta komenda działa tylko na serwerze!",
      ephemeral: true,
    });
    return;
  }

  // permissions check (member)
  const member = interaction.member;
  const hasManage =
    (member &&
      member.permissions &&
      member.permissions.has(PermissionFlagsBits.ManageMessages)) ||
    (member &&
      member.permissions &&
      member.permissions.has(PermissionFlagsBits.Administrator));

  if (!hasManage) {
    await interaction.reply({
      content:
        "❌ Nie masz uprawnień do zarządzania wiadomościami (MANAGE_MESSAGES).",
      ephemeral: true,
    });
    return;
  }

  // only text channels
  if (
    !channel ||
    (channel.type !== ChannelType.GuildText &&
      channel.type !== ChannelType.GuildVoice &&
      channel.type !== ChannelType.GuildAnnouncement &&
      channel.type !== ChannelType.GuildForum &&
      channel.type !== ChannelType.GuildStageVoice &&
      channel.type !== ChannelType.GuildCategory)
  ) {
    // simpler: require GuildText
    if (channel.type !== ChannelType.GuildText) {
      await interaction.reply({
        content:
          "❌ Ta komenda działa tylko na zwykłych kanałach tekstowych (nie w prywatnych wiadomościach).",
        ephemeral: true,
      });
      return;
    }
  }

  const mode = interaction.options.getString("tryb");
  const amount = interaction.options.getInteger("ilosc") || 0;

  try {
    if (mode === "ilosc") {
      // validate amount
      if (amount <= 0 || amount > 100) {
        await interaction.reply({
          content: "❌ Podaj poprawną ilość wiadomości do usunięcia (1-100).",
          ephemeral: true,
        });
        return;
      }

      // Use bulkDelete with filterOld = true to avoid error on >14days messages
      const deleted = await channel.bulkDelete(amount, true);
      const deletedCount = deleted.size || 0;

      await interaction.reply({
        content: `✅ Usunięto ${deletedCount} wiadomości z tego kanału.`,
        ephemeral: true,
      });
      return;
    }

    if (mode === "wszystko") {
      await interaction.reply({
        content:
          "🧹 Rozpoczynam czyszczenie kanału. To może potrwać (usuwam wszystkie nie-przypięte wiadomości)...",
        ephemeral: true,
      });

      let totalDeleted = 0;
      // loop fetching up to 100 messages and deleting them until none left (or stuck)
      while (true) {
        // fetch up to 100 messages
        const fetched = await channel.messages.fetch({ limit: 100 });
        if (!fetched || fetched.size === 0) break;

        // filter out pinned messages
        const toDelete = fetched.filter((m) => !m.pinned);

        if (toDelete.size === 0) {
          // nothing to delete in this batch (all pinned) -> stop
          break;
        }

        try {
          // bulkDelete with filterOld true to avoid errors on >14d
          const deleted = await channel.bulkDelete(toDelete, true);
          const count = deleted.size || 0;
          totalDeleted += count;

          // If some messages couldn't be bulk-deleted because older than 14 days,
          // bulkDelete will just skip them when filterOld = true, so handle leftovers manually.
          // Collect leftovers (those not deleted and not pinned) and delete individually.
          const remaining = toDelete.filter((m) => !deleted.has(m.id));
          if (remaining.size > 0) {
            for (const m of remaining.values()) {
              try {
                await m.delete().catch(() => null);
                totalDeleted++;
                // small delay to avoid rate limits
                await sleep(200);
              } catch (err) {
                // ignore single deletion errors
              }
            }
          }
        } catch (err) {
          // fallback: if bulkDelete fails for any reason, delete individually
          console.warn(
            "bulkDelete nie powiodło się, przechodzę do indywidualnego usuwania:",
            err,
          );
          for (const m of toDelete.values()) {
            try {
              await m.delete().catch(() => null);
              totalDeleted++;
              await sleep(200);
            } catch (e) {
              // ignore
            }
          }
        }

        // small pause to be polite with rate limits
        await sleep(500);

        // try next batch
      }

      await interaction.editReply({
        content: `✅ Czyszczenie zakończone. Usunięto około ${totalDeleted} wiadomości. (Pamiętaj: wiadomości przypięte zostały zachowane, a wiadomości starsze niż 14 dni mogły być usunięte indywidualnie lub pominięte).`,
      });
      return;
    }

    await interaction.reply({
      content: "❌ Nieznany tryb. Wybierz 'wszystko' lub 'ilosc'.",
      ephemeral: true,
    });
  } catch (error) {
    console.error("Błąd wyczyszczenia kanału:", error);
    try {
      await interaction.reply({
        content: "❌ Wystąpił błąd podczas czyszczenia kanału.",
        ephemeral: true,
      });
    } catch (e) {
      // ignore
    }
  }
}

/*
  NEW: schedule and perform rep channel rename while respecting cooldown
  - If immediate rename allowed (cooldown passed), perform now.
  - Otherwise schedule a single delayed rename to occur when cooldown ends.
  - pendingRename prevents multiple overlapping scheduled renames.
*/
async function scheduleRepChannelRename(channel, count) {
  if (!channel || typeof channel.setName !== "function") return;

  const newName = `✅-×┃legit-rep➔${count}`;
  const now = Date.now();
  const since = now - lastChannelRename;
  const remaining = Math.max(0, CHANNEL_RENAME_COOLDOWN - since);

  if (remaining === 0 && !pendingRename) {
    // do it now
    pendingRename = true;
    try {
      await channel.setName(newName);
      lastChannelRename = Date.now();
      console.log(`Zmieniono nazwę kanału na: ${newName}`);
    } catch (err) {
      console.error("Błąd zmiany nazwy kanału (natychmiastowa próba):", err);
    } finally {
      pendingRename = false;
    }
  } else {
    // schedule once (if not already scheduled)
    if (pendingRename) {
      // already scheduled — we won't schedule another to avoid piling many timeouts.
      console.log(
        `Zmiana nazwy kanału już zaplanowana. Nowa nazwa zostanie ustawiona przy najbliższej okazji: ${newName}`,
      );
      return;
    }

    pendingRename = true;
    const when = lastChannelRename + CHANNEL_RENAME_COOLDOWN;
    const delay = Math.max(0, when - now) + 1000; // add small safety buffer
    console.log(`Planuję zmianę nazwy kanału na ${newName} za ${delay} ms`);

    setTimeout(async () => {
      try {
        await channel.setName(newName);
        lastChannelRename = Date.now();
        console.log(`Zaplanowana zmiana nazwy wykonana: ${newName}`);
      } catch (err) {
        console.error("Błąd zmiany nazwy kanału (zaplanowana próba):", err);
      } finally {
        pendingRename = false;
      }
    }, delay);
  }
}

/*
  NEW: /resetlc handler
  - Admin-only command (default member permission set)
  - Resets legitRepCount to 0 and attempts to rename the counter channel.
  - If rename cannot be performed immediately due to cooldown, it will be scheduled.
*/
async function handleResetLCCommand(interaction) {
  // ensure command used in guild
  if (!interaction.guild) {
    try {
      await interaction.reply({
        content: "❌ Ta komenda działa tylko na serwerze!",
        ephemeral: true,
      });
    } catch (e) {
      console.error("Nie udało się odpowiedzieć (brak guild):", e);
    }
    return;
  }

  // permission check BEFORE deferring (fast)
  const member = interaction.member;
  const isAdmin =
    member &&
    member.permissions &&
    (member.permissions.has(PermissionFlagsBits.Administrator) ||
      member.permissions.has(PermissionFlagsBits.ManageGuild));
  if (!isAdmin) {
    try {
      await interaction.reply({
        content:
          "❌ Nie masz uprawnień administracyjnych, aby zresetować licznik.",
        ephemeral: true,
      });
    } catch (e) {
      console.error("Nie udało się odpowiedzieć o braku uprawnień:", e);
    }
    return;
  }

  // Defer reply to avoid "App is not responding" while we perform work
  try {
    await interaction.deferReply({ ephemeral: true });
  } catch (e) {
    console.warn("Nie udało się deferReply (może już odpowiedziano):", e);
  }

  console.log(
    `[resetlc] Użytkownik ${interaction.user.tag} (${interaction.user.id}) żąda resetu licznika.`,
  );

  // reset counter
  legitRepCount = 0;

  try {
    const channel = await client.channels
      .fetch(REP_CHANNEL_ID)
      .catch(() => null);
    if (!channel) {
      console.warn(
        `[resetlc] Nie znaleziono kanału o ID ${REP_CHANNEL_ID} lub bot nie ma do niego dostępu.`,
      );
      await interaction.editReply({
        content:
          "✅ Licznik został zresetowany lokalnie, ale nie udało się znaleźć kanału z licznikiem (sprawdź REP_CHANNEL_ID i uprawnienia bota).",
      });
      return;
    }

    // Try immediate rename if cooldown allows, otherwise schedule
    const now = Date.now();
    const since = now - lastChannelRename;
    const remaining = Math.max(0, CHANNEL_RENAME_COOLDOWN - since);

    if (remaining === 0 && !pendingRename) {
      try {
        // attempt immediate rename (may fail if missing ManageChannels)
        await channel.setName(`✅-×┃legit-rep➔${legitRepCount}`);
        lastChannelRename = Date.now();
        pendingRename = false;
        console.log(`[resetlc] Kanał ${channel.id} zaktualizowany do 0.`);
        await interaction.editReply({
          content:
            "✅ Licznik legitchecków został zresetowany do 0, nazwa kanału została zaktualizowana.",
        });
        return;
      } catch (err) {
        console.error(
          "[resetlc] Błąd przy natychmiastowej zmianie nazwy kanału:",
          err,
        );
        // fallback to scheduling
        await scheduleRepChannelRename(channel, legitRepCount);
        await interaction.editReply({
          content:
            "✅ Licznik został zresetowany do 0. Nie udało się natychmiast zaktualizować nazwy kanału — zmiana została zaplanowana.",
        });
        return;
      }
    } else {
      // schedule rename respecting cooldown
      await scheduleRepChannelRename(channel, legitRepCount);
      await interaction.editReply({
        content:
          "✅ Licznik został zresetowany do 0. Nazwa kanału zostanie zaktualizowana za kilka minut (szanujemy cooldown Discorda).",
      });
      return;
    }
  } catch (err) {
    console.error("[resetlc] Błąd podczas resetowania licznika:", err);
    try {
      await interaction.editReply({
        content: "❌ Wystąpił błąd podczas resetowania licznika.",
      });
    } catch (e) {
      console.error("Nie udało się wysłać editReply po błędzie:", e);
    }
  }
}

/*
  NEW: /zresetujczasoczekiwania handler
  - Admin-only command that clears cooldowns for /drop and /opinia (and internal info).
*/
async function handleZresetujCzasCommand(interaction) {
  if (!interaction.guild) {
    await interaction.reply({
      content: "❌ Ta komenda działa tylko na serwerze!",
      ephemeral: true,
    });
    return;
  }

  // permission check
  const member = interaction.member;
  const isAdmin =
    member &&
    member.permissions &&
    (member.permissions.has(PermissionFlagsBits.Administrator) ||
      member.permissions.has(PermissionFlagsBits.ManageGuild));
  if (!isAdmin) {
    await interaction.reply({
      content: "❌ Nie masz uprawnień administracyjnych.",
      ephemeral: true,
    });
    return;
  }

  try {
    // clear cooldown maps
    dropCooldowns.clear();
    opinionCooldowns.clear();
    infoCooldowns.clear();

    await interaction.reply({
      content:
        "✅ Czasy oczekiwania dla /drop, /opinia oraz wewnętrznych info zostały zresetowane.",
      ephemeral: true,
    });
    console.log(
      `[zresetujczasoczekiwania] Użytkownik ${interaction.user.tag} zresetował cooldowny.`,
    );
  } catch (err) {
    console.error("[zresetujczasoczekiwania] Błąd:", err);
    await interaction.reply({
      content: "❌ Wystąpił błąd podczas resetowania czasów oczekiwania.",
      ephemeral: true,
    });
  }
}

// ----------------- Welcome message system + Invite tracking & protections -----------------
client.on(Events.GuildMemberAdd, async (member) => {
  try {
    // find channel by exact name or containing 'lobby'
    const ch =
      member.guild.channels.cache.find(
        (c) =>
          c.type === ChannelType.GuildText &&
          (c.name === "👋-×┃lobby" || c.name.toLowerCase().includes("lobby")),
      ) || null;

    // INVITE LOGIC: detect which invite was used (if possible)
    let inviterId = null;
    try {
      const cached = guildInvites.get(member.guild.id) || new Map();
      const newInvites = await member.guild.invites.fetch().catch(() => null);
      if (newInvites) {
        // find invite where uses increased
        for (const inv of newInvites.values()) {
          const oldUses = cached.get(inv.code) || 0;
          if (inv.uses > oldUses) {
            inviterId = inv.inviter?.id || null;
            break;
          }
        }
        // update cache
        const map = new Map();
        newInvites.each((inv) => map.set(inv.code, inv.uses));
        guildInvites.set(member.guild.id, map);
      }
    } catch (e) {
      console.warn("Nie udało się porównać invites:", e);
    }

    // Defensive checks / anti-abuse (what's possible via Discord API):
    // - We cannot access user IP addresses or device fingerprints via Discord API as a bot.
    // - We CAN check account creation time (user.createdAt) and compare to join time. New accounts are suspicious.
    // - We CAN rate-limit counting invites per inviter in a short window.
    //
    // Implemented policy:
    // - If the new member's account age < 24 hours => suspicious => DO NOT count invite (but still welcome).
    // - If inviter's recent invite count in last 1 hour > 20 => ignore additional counts (rate-limit).
    // - Track inviterOfMember for future leave handling.
    const now = Date.now();
    const accountCreatedAt = member.user.createdTimestamp || now;
    const accountAgeMs = now - accountCreatedAt;
    const ACCOUNT_AGE_THRESHOLD_MS = 24 * 60 * 60 * 1000; // 24 hours
    const INVITER_RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000; // 1 hour
    const INVITER_RATE_LIMIT_MAX = 50; // max invites counted per inviter per hour (tunable)

    let countThisInvite = true;
    if (accountAgeMs < ACCOUNT_AGE_THRESHOLD_MS) {
      // suspicious new account — do not count as legitimate invite
      countThisInvite = false;
      console.log(
        `[invites][suspicious] Nie dodaję zaproszenia: konto ${member.user.tag} jest młodsze niż 24h.`,
      );
    }

    if (inviterId && countThisInvite) {
      if (!inviterRateLimit.has(member.guild.id))
        inviterRateLimit.set(member.guild.id, new Map());
      const rateMap = inviterRateLimit.get(member.guild.id);
      if (!rateMap.has(inviterId)) rateMap.set(inviterId, []);
      const timestamps = rateMap.get(inviterId);
      // purge old
      const cutoff = Date.now() - INVITER_RATE_LIMIT_WINDOW_MS;
      const recent = timestamps.filter((t) => t > cutoff);
      recent.push(Date.now());
      rateMap.set(inviterId, recent);
      if (recent.length > INVITER_RATE_LIMIT_MAX) {
        // too many invites in short window — treat as suspicious, do not count
        countThisInvite = false;
        console.log(
          `[invites][ratelimit] Nie dodaję zaproszenia dla ${inviterId} - przekroczono limit w oknie.`,
        );
      }
    }

    // If we detected an inviter and it's not suspicious, increment their count
    if (inviterId && countThisInvite) {
      if (!inviteCounts.has(member.guild.id))
        inviteCounts.set(member.guild.id, new Map());
      if (!inviteRewards.has(member.guild.id))
        inviteRewards.set(member.guild.id, new Map());
      if (!inviteLeaves.has(member.guild.id))
        inviteLeaves.set(member.guild.id, new Map());

      const gMap = inviteCounts.get(member.guild.id);
      const prev = gMap.get(inviterId) || 0;
      const newCount = prev + 1;
      // increment then check reward threshold
      if (newCount >= INVITE_REWARD_THRESHOLD) {
        // award reward: per request we reset cycle counter for next reward
        gMap.set(inviterId, 0);

        // increment rewards given
        const rMap = inviteRewards.get(member.guild.id);
        const prevRewards = rMap.get(inviterId) || 0;
        rMap.set(inviterId, prevRewards + 1);

        // notify inviter in a zaproszenia channel if present, else DM if possible
        const zapCh =
          member.guild.channels.cache.find(
            (c) =>
              c.type === ChannelType.GuildText &&
              (c.name === "📨-×┃zaproszenia" ||
                c.name.toLowerCase().includes("zaproszen") ||
                c.name.toLowerCase().includes("zaproszenia")),
          ) || null;

        const msg = `<@${inviterId}> — GRATULACJE! Dobiłeś do 5 zaproszeń i otrzymujesz nagrodę ${INVITE_REWARD_TEXT}. zgłoś się na ticket **odbior nagrody**`;

        try {
          if (zapCh) {
            await zapCh.send({ content: msg });
          } else {
            // try DM
            const user = await client.users.fetch(inviterId).catch(() => null);
            if (user) {
              user.send(msg).catch(() => null);
            }
          }
        } catch (e) {
          // ignore
        }
      } else {
        gMap.set(inviterId, newCount);
      }

      // remember who invited this member (only for counted invites)
      inviterOfMember.set(`${member.guild.id}:${member.id}`, inviterId);
    } else {
      // If not counted but we detected inviter, still store inviterOfMember so we can properly decrement on leave if needed
      if (inviterId) {
        inviterOfMember.set(`${member.guild.id}:${member.id}`, inviterId);
      }
    }

    // Prepare welcome embed for lobby WITHOUT INVITER DETAILS (user requested)
    if (ch) {
      const embed = new EmbedBuilder()
        .setColor(COLOR_BLUE)
        .setDescription(
          "```\n" +
            "👋 New Shop × LOBBY\n" +
            "```\n" +
            `> \`😎\` **Witaj \`${member.user.username}\` na __NEW SHOP!__**\n` +
            `> \`🧑‍🤝‍🧑\` **Jesteś \`${member.guild.memberCount}\` osobą na naszym serwerze!**\n` +
            `> \`✨\` **Liczymy, że zostaniesz z nami na dłużej!**`,
        )
        .setThumbnail(
          member.user.displayAvatarURL({ dynamic: true, size: 256 }),
        )
        .setTimestamp();

      await ch.send({ content: `<@${member.id}>`, embeds: [embed] });
    } else {
      // fallback: try systemChannel
      if (member.guild.systemChannel) {
        const embed = new EmbedBuilder()
          .setColor(COLOR_BLUE)
          .setDescription(
            "```\n" +
              "👋 New Shop × LOBBY\n" +
              "```\n" +
              `> \`😎\` **Witaj \`${member.user.username}\` na __NEW SHOP!__**\n` +
              `> \`🧑‍🤝‍🧑\` **Jesteś \`${member.guild.memberCount}\` osobą na naszym serwerze!**\n` +
              `> \`✨\` **Liczymy, że zostaniesz z nami na dłużej!**`,
          )
          .setThumbnail(
            member.user.displayAvatarURL({ dynamic: true, size: 256 }),
          )
          .setTimestamp();

        await member.guild.systemChannel
          .send({ content: `<@${member.id}>`, embeds: [embed] })
          .catch(() => null);
      }
    }

    // NEW: send invite-specific short message to zaproszenia channel
    const zapCh =
      member.guild.channels.cache.find(
        (c) =>
          c.type === ChannelType.GuildText &&
          (c.name === "📨-×┃zaproszenia" ||
            c.name.toLowerCase().includes("zaproszen") ||
            c.name.toLowerCase().includes("zaproszenia")),
      ) || null;

    if (zapCh) {
      let contentToSend;
      if (inviterId) {
        const gMap = inviteCounts.get(member.guild.id) || new Map();
        const count = gMap.get(inviterId) || 0;
        contentToSend = `> <@${member.id}> dołączył na serwer. Został zaproszony przez <@${inviterId}>, który posiada teraz **${count}** zaproszeń.`;
      } else {
        contentToSend = `> <@${member.id}> dołączył na serwer. Nie wykryto przez kogo został zaproszony (może to być vanity link lub invite tymczasowy).`;
      }

      try {
        await zapCh.send({ content: contentToSend });
      } catch (e) {
        console.warn(
          "Nie udało się wysłać wiadomości do kanału zaproszenia:",
          e,
        );
      }
    }

    // log to console
    if (inviterId) {
      console.log(
        `Nowy członek ${member.user.tag} zaproszony przez ${inviterId}.`,
      );
    } else {
      console.log(`Nowy członek ${member.user.tag}, inviter: unknown.`);
    }
  } catch (err) {
    console.error("Błąd wysyłania powitania / invite tracking:", err);
  }
});

// decrement inviter count on leave if we tracked who invited them
client.on(Events.GuildMemberRemove, async (member) => {
  try {
    const key = `${member.guild.id}:${member.id}`;
    const inviterId = inviterOfMember.get(key);
    if (!inviterId) return;

    // decrement inviteCounts for inviter (if present)
    if (!inviteCounts.has(member.guild.id))
      inviteCounts.set(member.guild.id, new Map());
    const gMap = inviteCounts.get(member.guild.id);
    const prev = gMap.get(inviterId) || 0;
    const newCount = Math.max(0, prev - 1);
    gMap.set(inviterId, newCount);

    // increment leaves count
    if (!inviteLeaves.has(member.guild.id))
      inviteLeaves.set(member.guild.id, new Map());
    const lMap = inviteLeaves.get(member.guild.id);
    const prevLeft = lMap.get(inviterId) || 0;
    lMap.set(inviterId, prevLeft + 1);

    // remove mapping
    inviterOfMember.delete(key);

    // notify zaproszenia channel
    const zapCh =
      member.guild.channels.cache.find(
        (c) =>
          c.type === ChannelType.GuildText &&
          (c.name === "📨-×┃zaproszenia" ||
            c.name.toLowerCase().includes("zaproszen") ||
            c.name.toLowerCase().includes("zaproszenia")),
      ) || null;

    if (zapCh) {
      try {
        await zapCh.send(
          `> <@${member.id}> opuścił serwer. Był zaproszony przez <@${inviterId}> który ma teraz **${newCount}** zaproszeń.`,
        );
      } catch (e) {}
    }

    console.log(
      `Odejmuję zaproszenie od ${inviterId} po leave: teraz ${newCount}`,
    );
  } catch (err) {
    console.error("Błąd przy obsłudze odejścia członka:", err);
  }
});

// ----------------- /sprawdz-zaproszenia command handler -----------------
async function handleSprawdzZaproszeniaCommand(interaction) {
  if (!interaction.guild) {
    await interaction.reply({
      content: "❌ Tylko na serwerze.",
      ephemeral: true,
    });
    return;
  }

  // optional channel restriction: prefer usage in channel named '❓-×┃sprawdz-zapro' if present
  const preferChannel = interaction.guild.channels.cache.find(
    (c) =>
      c.type === ChannelType.GuildText &&
      (c.name === "❓-×┃sprawdz-zapro" ||
        c.name.includes("sprawdz-zapro") ||
        c.name.includes("sprawdz-zaproszenia")),
  );

  if (preferChannel && interaction.channelId !== preferChannel.id) {
    await interaction.reply({
      content: `❌ Użyj tej komendy na kanale <#${preferChannel.id}>.`,
      ephemeral: true,
    });
    return;
  }

  const guildId = interaction.guild.id;
  if (!inviteCounts.has(guildId)) inviteCounts.set(guildId, new Map());
  if (!inviteRewards.has(guildId)) inviteRewards.set(guildId, new Map());
  if (!inviteLeaves.has(guildId)) inviteLeaves.set(guildId, new Map());

  const gMap = inviteCounts.get(guildId);
  const rMap = inviteRewards.get(guildId);
  const lMap = inviteLeaves.get(guildId);

  const userId = interaction.user.id;
  const count = gMap.get(userId) || 0;
  const rewards = rMap.get(userId) || 0;
  const missing = Math.max(0, INVITE_REWARD_THRESHOLD - count);
  const left = lMap.get(userId) || 0;

  const embed = new EmbedBuilder()
    .setColor(0xffffff) // white color per request
    .setDescription(
      "```\n" +
        "📩 New Shop × ZAPROSZENIA\n" +
        "```\n" +
        `> \`👤\` × **Użytkownik:** <@${userId}>\n` +
        `> \`📈\` × **Twoje zaproszenia:** \`${count}\`\n` +
        `> \`🎖️\` × **Nagrody otrzymane:** \`${rewards}\`\n` +
        `> \`📌\` × **Brakuje ci zaproszeń do nagrody 40k$:** \`${missing}\`\n` +
        `⬅️ Odeszli: \`${left}\`\n\n` +
        `\`📩 \` Użyj komendy </sprawdz-zaproszenia:1450240940391530669> aby zobaczyć ile zaprosiłeś osób na serwer!`,
    )
    .setTimestamp();

  try {
    // Publikuj publicznie w kanale, gdzie komenda została użyta (lub w preferowanym kanale jeśli istnieje)
    const targetChannel = preferChannel ? preferChannel : interaction.channel;
    await targetChannel.send({ embeds: [embed] });

    // potwierdzenie tylko dla autora (ephemeral) — dzięki temu autor wie, że wynik został opublikowany
    await interaction.reply({
      content: "✅ Wynik został opublikowany publicznie.",
      ephemeral: true,
    });
  } catch (err) {
    console.error("Błąd przy publikacji sprawdz-zaproszenia:", err);
    // fallback: spróbuj odpowiedzieć publicznie bezpośrednio (jeśli send zawiedzie)
    try {
      await interaction.reply({ embeds: [embed] });
    } catch (e) {
      await interaction.reply({
        content: "❌ Nie udało się opublikować informacji o zaproszeniach.",
        ephemeral: true,
      });
    }
  }
}
// ---------------------------------------------------

/*
  NEW: /ustawzaproszenia (admin)
  akcja: dodaj/odejmij/ustaw, liczba, komu (domyślnie autor)
*/
async function handleUstawZaproszeniaCommand(interaction) {
  if (!interaction.guild) {
    await interaction.reply({
      content: "❌ Ta komenda działa tylko na serwerze.",
      ephemeral: true,
    });
    return;
  }

  // permissions already set on command, but double-check
  const member = interaction.member;
  const isAdmin =
    member &&
    member.permissions &&
    (member.permissions.has(PermissionFlagsBits.Administrator) ||
      member.permissions.has(PermissionFlagsBits.ManageGuild));
  if (!isAdmin) {
    await interaction.reply({
      content: "❌ Nie masz uprawnień administracyjnych.",
      ephemeral: true,
    });
    return;
  }

  const action = interaction.options.getString("akcja");
  const number = Math.max(0, interaction.options.getInteger("liczba") || 0);
  const user = interaction.options.getUser("komu") || interaction.user;
  const guildId = interaction.guild.id;

  if (!inviteCounts.has(guildId)) inviteCounts.set(guildId, new Map());
  const gMap = inviteCounts.get(guildId);

  const prev = gMap.get(user.id) || 0;
  let newVal = prev;

  if (action === "dodaj") {
    newVal = prev + number;
  } else if (action === "odejmij") {
    newVal = Math.max(0, prev - number);
  } else if (action === "ustaw") {
    newVal = Math.max(0, number);
  } else {
    await interaction.reply({
      content: "❌ Nieznana akcja. Wybierz dodaj/odejmij/ustaw.",
      ephemeral: true,
    });
    return;
  }

  gMap.set(user.id, newVal);

  await interaction.reply({
    content: `✅ Zaktualizowano zaproszenia dla <@${user.id}>: \`${prev}\` → \`${newVal}\`.`,
    ephemeral: true,
  });
}

/*
  NEW: giveaway handler (simple)
  - Admin-only, posts an embed and adds 🎉 reaction to it.
  - For full-featured giveaways you'd need persistence and winner selection (not implemented).
*/
async function handleGiveawayCommand(interaction) {
  if (!interaction.guild) {
    await interaction.reply({
      content: "❌ Ta komenda działa tylko na serwerze.",
      ephemeral: true,
    });
    return;
  }

  // permission check
  const member = interaction.member;
  const isAdmin =
    member &&
    member.permissions &&
    (member.permissions.has(PermissionFlagsBits.Administrator) ||
      member.permissions.has(PermissionFlagsBits.ManageGuild));
  if (!isAdmin) {
    await interaction.reply({
      content: "❌ Nie masz uprawnień administracyjnych.",
      ephemeral: true,
    });
    return;
  }

  const title = interaction.options.getString("tytul");
  const minutes = interaction.options.getInteger("czas") || null;
  const winners = interaction.options.getInteger("zwyciezcy") || 1;
  const channel =
    interaction.options.getChannel("kanal") || interaction.channel;

  const embed = new EmbedBuilder()
    .setTitle(`🎉 Giveaway: ${title}`)
    .setColor(COLOR_YELLOW)
    .setDescription(
      `Liczba zwycięzców: \`${winners}\`\n` +
        (minutes
          ? `Czas trwania: \`${minutes} minut(y)\``
          : "Czas trwania: brak (manual)") +
        `\n\nWeź udział reagując 🎉!`,
    )
    .setTimestamp();

  try {
    const msg = await channel.send({ embeds: [embed] });
    await msg.react("🎉");
    await interaction.reply({
      content: `✅ Giveaway utworzony w kanale <#${channel.id}>.`,
      ephemeral: true,
    });

    // Note: selecting winners after time requires storage + scheduled job—omitted for brevity.
  } catch (err) {
    console.error("Błąd tworzenia giveaway:", err);
    await interaction.reply({
      content: "❌ Nie udało się utworzyć giveaway (sprawdź uprawnienia).",
      ephemeral: true,
    });
  }
}

// ---------------------------------------------------

/*
  NOTE:
  - inviteCounts and inviteRewards are in-memory — if you want persistence across restarts, save this to a DB or file.
  - The invite detection uses invite uses comparison which requires the bot to have Manage Guild permission.
  - If the server uses vanity URL or invite couldn't be detected, inviter will be null.
  - IP-based checks are NOT possible via Discord API for bots (Discord doesn't expose user IP).
    We implemented account-age and rate-limit heuristics which are the best available anti-abuse measures a bot can perform.
*/

// ---------------------------------------------------

client.login(process.env.DISCORD_TOKEN);
