export type BotLocale = "ca" | "es" | "en";

const CATALAN_HINT_RE =
  /\b(?:hola|bon dia|bona tarda|bona nit|siusplau|si us plau|gràcies|gracies|mercès|vull|vols|volem|necessito|pots|podries|ajuda'm|ajudar|què|això|aixo|allò|perquè|perque|com|també|tambe|molt|està|són|fes-me|mira'm|recorda'm|envia'm|busca'm|diga'm|avui|demà|dema|català|quin|quina|quins|quines|els|les|dels|pel|pels|amb|per|anar|fer|millor|millors|aquest|aquesta|aquests|aquestes|quan|quant|quants|quantes|tinc|tens|hem|heu|han|estic|ets|som|sou|gens|caldria|hauria|hauries)\b/i;

const SPANISH_HINT_RE =
  /\b(?:buenos días|buenas tardes|buenas noches|por favor|gracias|quiero|necesito|puedes|podrías|ayúdame|ayudar|qué|esto|porque|cómo|también|muy|está|son|hazme|mírame|recuérdame|envíame|búscame|dime|hoy|mañana|español)\b/i;

export function parseBotLocale(raw?: string): BotLocale | undefined {
  if (!raw) return undefined;
  const norm = raw.trim().toLowerCase();
  if (!norm) return undefined;
  if (norm === "ca" || norm.startsWith("ca-") || norm.startsWith("ca_")) return "ca";
  if (norm === "es" || norm.startsWith("es-") || norm.startsWith("es_")) return "es";
  if (norm === "en" || norm.startsWith("en-") || norm.startsWith("en_")) return "en";
  return undefined;
}

export function detectLocaleFromText(text: string): BotLocale | undefined {
  const trimmed = text.trim();
  if (!trimmed || trimmed.startsWith("/")) return undefined;
  const caMatches = trimmed.match(new RegExp(CATALAN_HINT_RE.source, "gi"))?.length ?? 0;
  const esMatches = trimmed.match(new RegExp(SPANISH_HINT_RE.source, "gi"))?.length ?? 0;
  if (caMatches > 0 && caMatches >= esMatches) return "ca";
  if (esMatches > caMatches) return "es";
  return undefined;
}

const KNOWN_ACRONYMS = new Set([
  "T3",
  "AI",
  "ID",
  "URL",
  "PDF",
  "SMS",
  "OTP",
  "QR",
  "PIN",
  "HTTP",
  "HTTPS",
  "HTML",
  "CSV",
  "IMAP",
  "SMTP",
  "DNS",
  "SSH",
]);

const KNOWN_PROPER_WORDS: Readonly<Record<string, string>> = {
  github: "GitHub",
  gmail: "Gmail",
  google: "Google",
  calendar: "Calendar",
  drive: "Drive",
  youtube: "YouTube",
  whatsapp: "WhatsApp",
  telegram: "Telegram",
  notion: "Notion",
  slack: "Slack",
  linear: "Linear",
  jira: "Jira",
  figma: "Figma",
  spotify: "Spotify",
  icloud: "iCloud",
  macos: "macOS",
  ios: "iOS",
};

/**
 * Turns a snake_case / kebab-case / camelCase identifier into readable words
 * while preserving acronyms (e.g. T3, PDF) and well-known brand casing (GitHub, Gmail).
 */
export function humanizeIdentifier(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[._/-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return raw;
  const words = cleaned.split(" ");
  return words
    .map((word, idx) => {
      const upper = word.toUpperCase();
      if (KNOWN_ACRONYMS.has(upper)) return upper;
      const lower = word.toLowerCase();
      if (KNOWN_PROPER_WORDS[lower]) return KNOWN_PROPER_WORDS[lower]!;
      // Preserve existing all-caps acronyms (2-5 chars) like "USA" or "RSS"
      if (word.length >= 2 && word.length <= 5 && word === upper && /[A-Z]/.test(word)) {
        return word;
      }
      if (idx === 0) return lower.charAt(0).toUpperCase() + lower.slice(1);
      return lower;
    })
    .join(" ");
}

const FRIENDLY_TOOL_NAMES: Readonly<Record<string, string>> = {
  save_note: "Save note",
  read_note: "Read note",
  bash: "Run command",
  bash_with_secret: "Run command with saved credentials",
  http_request: "Web request",
  web_fetch: "Fetch webpage",
  web_search: "Web search",
  send_file: "Send file",
  secret_delete: "Delete saved credential",
  update_workspace_doc: "Update assistant settings",
  set_bot_avatar_pack: "Update profile picture",
  upsert_routine: "Save routine",
  delete_routine: "Delete routine",
  toggle_routine: "Toggle routine",
  run_routine: "Run routine",
  watch_create: "Monitor update",
  memory_propose_update: "Save to memory",
};

export function friendlyToolLabel(toolName: string): string {
  return FRIENDLY_TOOL_NAMES[toolName] ?? humanizeIdentifier(toolName);
}

const FRIENDLY_SERVICES: Record<BotLocale, Readonly<Record<string, string>>> = {
  ca: {
    gog: "Google",
    "chrome-devtools": "Navegador",
    "cua-driver": "Escriptori",
    "t3-code": "Tasques",
    github: "GitHub",
    summarize: "Resums",
  },
  es: {
    gog: "Google",
    "chrome-devtools": "Navegador",
    "cua-driver": "Escritorio",
    "t3-code": "Tareas",
    github: "GitHub",
    summarize: "Resúmenes",
  },
  en: {
    gog: "Google",
    "chrome-devtools": "Browser",
    "cua-driver": "Desktop",
    "t3-code": "Tasks",
    github: "GitHub",
    summarize: "Summaries",
  },
};

const FRIENDLY_ACTIONS: Record<BotLocale, Readonly<Record<string, string>>> = {
  ca: {
    calendar_create_event: "Crear esdeveniment al calendari",
    calendar_update_event: "Canviar esdeveniment del calendari",
    calendar_delete_event: "Esborrar esdeveniment del calendari",
    gmail_send: "Enviar correu",
    send_email: "Enviar correu",
    gmail_reply: "Respondre correu",
    gmail_create_draft: "Crear esborrany de correu",
    gmail_delete: "Esborrar correu",
    tasks_create: "Crear tasca",
    tasks_complete: "Marcar tasca com a feta",
    drive_upload: "Pujar fitxer a Drive",
    drive_share: "Compartir fitxer a Drive",
    contacts_create: "Afegir contacte",
    save_note: "Desar nota",
    read_note: "Llegir nota",
  },
  es: {
    calendar_create_event: "Crear evento en el calendario",
    calendar_update_event: "Cambiar evento del calendario",
    calendar_delete_event: "Borrar evento del calendario",
    gmail_send: "Enviar correo",
    send_email: "Enviar correo",
    gmail_reply: "Responder correo",
    gmail_create_draft: "Crear borrador de correo",
    gmail_delete: "Borrar correo",
    tasks_create: "Crear tarea",
    tasks_complete: "Marcar tarea hecha",
    drive_upload: "Subir archivo a Drive",
    drive_share: "Compartir archivo en Drive",
    contacts_create: "Añadir contacto",
    save_note: "Guardar nota",
    read_note: "Leer nota",
  },
  en: {
    calendar_create_event: "Create calendar event",
    calendar_update_event: "Update calendar event",
    calendar_delete_event: "Delete calendar event",
    gmail_send: "Send email",
    send_email: "Send email",
    gmail_reply: "Reply to email",
    gmail_create_draft: "Create email draft",
    gmail_delete: "Delete email",
    tasks_create: "Create task",
    tasks_complete: "Complete task",
    drive_upload: "Upload file to Drive",
    drive_share: "Share file on Drive",
    contacts_create: "Add contact",
    save_note: "Save note",
    read_note: "Read note",
  },
};

export function friendlyServiceName(server: string, locale: BotLocale = "en"): string {
  const lower = server.trim().toLowerCase();
  if (!lower) return "";
  const exact = FRIENDLY_SERVICES[locale][lower];
  if (exact) return exact;
  if (lower.startsWith("gog-") || lower.startsWith("gog_")) {
    const account = humanizeIdentifier(server.slice(4));
    return account ? `Google (${account.toLowerCase()})` : "Google";
  }
  return humanizeIdentifier(server);
}

export function friendlyActionLabel(tool: string, locale: BotLocale = "en"): string {
  const lower = tool.trim().toLowerCase();
  if (!lower) return "";
  const exact = FRIENDLY_ACTIONS[locale][lower];
  if (exact) return exact;
  return FRIENDLY_TOOL_NAMES[lower] ?? humanizeIdentifier(tool);
}

/**
 * Formats a stored permission entry (including legacy `server.tool_name` labels)
 * into plain everyday language suitable for the Permissions tab.
 */
export function formatPermissionLabel(
  key: string,
  storedLabel: string,
  locale: BotLocale = "en",
): string {
  const mcpMatch = /^mcp:([^:]+):[^:]+:(.+)$/.exec(key);
  if (mcpMatch) {
    const server = mcpMatch[1]!;
    const tool = mcpMatch[2]!;
    const action = friendlyActionLabel(tool, locale);
    const service = friendlyServiceName(server, locale);
    if (!service || action.toLowerCase().includes(service.toLowerCase())) {
      return action;
    }
    return `${action} · ${service}`;
  }
  if (key.startsWith("tool:")) {
    return friendlyActionLabel(key.slice("tool:".length), locale);
  }
  if (key.startsWith("secret:")) {
    const names = key
      .slice("secret:".length)
      .split(",")
      .map((s) => humanizeIdentifier(s))
      .filter(Boolean)
      .join(", ");
    const prefix = locale === "ca" ? "Credencials" : locale === "es" ? "Credenciales" : "Credentials";
    return names ? `${prefix}: ${names}` : prefix;
  }
  const httpMatch = /^http:([^:]+):([A-Z]+)$/.exec(key);
  if (httpMatch) {
    const host = httpMatch[1]!;
    const method = httpMatch[2]!;
    const verb =
      locale === "ca"
        ? method === "PUT" || method === "PATCH"
          ? "Actualitzar dades"
          : "Enviar dades"
        : locale === "es"
          ? method === "PUT" || method === "PATCH"
            ? "Actualizar datos"
            : "Enviar datos"
          : method === "PUT" || method === "PATCH"
            ? "Update data"
            : "Send data";
    return `${verb} · ${host}`;
  }
  const dotMatch = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_:-]+)$/.exec(storedLabel.trim());
  if (dotMatch) {
    const action = friendlyActionLabel(dotMatch[2]!, locale);
    const service = friendlyServiceName(dotMatch[1]!, locale);
    return service ? `${action} · ${service}` : action;
  }
  if (/^[a-z0-9_.-]+$/.test(storedLabel.trim()) && /[_.-]/.test(storedLabel)) {
    return friendlyActionLabel(storedLabel.trim(), locale);
  }
  return storedLabel;
}

/**
 * Formats an MCP server + tool pair cleanly without repeating the server name
 * when the card title already identifies it, and preserving acronyms/casing.
 */
export function humanizeServiceAction(
  server: string,
  tool: string,
  opts?: { includeServer?: boolean; locale?: BotLocale },
): string {
  const locale = opts?.locale ?? "en";
  const prettyTool = friendlyActionLabel(tool, locale);
  const prettyServer = server ? friendlyServiceName(server, locale) : "";
  if (!opts?.includeServer || !prettyServer) {
    return prettyTool || prettyServer || "this action";
  }
  const toolLower = prettyTool.toLowerCase();
  const serverLower = prettyServer.toLowerCase();
  const firstServerToken = serverLower.split(" ")[0] ?? "";
  if (
    toolLower.startsWith(serverLower) ||
    (firstServerToken.length >= 2 && toolLower.startsWith(`${firstServerToken} `))
  ) {
    return prettyTool;
  }
  return `${prettyTool} · ${prettyServer}`;
}

export interface SystemMessages {
  readonly presenceThinking: string;
  readonly presenceSearching: string;
  readonly presenceWorking: string;
  readonly presenceTranscribing: string;
  readonly presenceCompacting: string;
  readonly presenceWaitingReply: string;
  readonly presenceWaitingApproval: string;
  readonly errorTurnLimit: string;
  readonly errorNoModel: string;
  readonly errorContextOverflow: string;
  readonly errorQuota: string;
  readonly errorQuotaRetryAt: (time: string) => string;
  readonly errorAuth: string;
  readonly errorRateLimit: string;
  readonly errorTransient: string;
  readonly errorOther: string;
  readonly errorDailyLimit: string;
  readonly presencePaused: string;
  readonly presenceUnavailable: string;
  readonly presenceTooLong: string;
  readonly presenceLimitReached: string;
  readonly presenceConnectionIssue: string;
  readonly presenceBusy: string;
  readonly presenceHiccup: string;
  readonly presenceCouldNotFinish: string;
  readonly allowAlways: string;
  readonly allowPrefix: string;
  readonly alwaysAllowEnabled: (label: string) => string;
  readonly approveLabel: string;
  readonly denyLabel: string;
  readonly fullDetailsAbove: string;
  readonly defaultApprovalPrompt: (action: string) => string;
  readonly startGreeting: string;
  readonly syncDone: string;
  readonly syncEmpty: string;
  readonly syncCooldown: (sec: number) => string;
  readonly watchPausedNotice: (label: string) => string;
  readonly routinePausedNotice: (label: string) => string;
  readonly configSaveFailed: string;
}

const MESSAGES: Record<BotLocale, SystemMessages> = {
  ca: {
    presenceThinking: "Pensant…",
    presenceSearching: "Cercant…",
    presenceWorking: "Treballant…",
    presenceTranscribing: "Escoltant àudio…",
    presenceCompacting: "Resumint conversa…",
    presenceWaitingReply: "Esperant la teva resposta",
    presenceWaitingApproval: "Esperant confirmació",
    errorTurnLimit: "Això ha requerit més passos del previst. Envia un altre missatge si vols que continuï.",
    errorNoModel: "Ara mateix no estic disponible. Torna-ho a provar més tard.",
    errorContextOverflow: "Aquesta conversa s'ha fet massa llarga per recordar-la tota de cop. Torna-ho a provar o comença un tema nou.",
    errorQuota: "He arribat al límit d'ús per ara. Torna-ho a provar més tard.",
    errorQuotaRetryAt: (time) => `He arribat al límit d'ús per ara. Pots tornar-ho a provar a partir de les ${time}.`,
    errorAuth: "Tinc problemes per connectar-me ara mateix. Torna-ho a provar més tard.",
    errorRateLimit: "Ara mateix vaig una mica saturat. Torna-ho a provar d'aquí a un minut.",
    errorTransient: "Petit entrebanc temporal. Torna-ho a provar d'aquí a un moment.",
    errorOther: "Ho sento, no he pogut acabar això ara mateix. Torna-ho a provar.",
    errorDailyLimit: "He arribat al límit d'ús d'avui. Podem continuar demà.",
    presencePaused: "En pausa",
    presenceUnavailable: "No disponible",
    presenceTooLong: "Conversa massa llarga",
    presenceLimitReached: "Límit d'ús",
    presenceConnectionIssue: "Error de connexió",
    presenceBusy: "Ocupat",
    presenceHiccup: "Entrebanc temporal",
    presenceCouldNotFinish: "No s'ha pogut acabar",
    allowAlways: "Permet-ho sempre",
    allowPrefix: "Permès",
    alwaysAllowEnabled: (label) => `Permès sempre: ${label}`,
    approveLabel: "Acceptar",
    denyLabel: "Cancel·lar",
    fullDetailsAbove: "Tens tots els detalls al missatge de dalt.",
    defaultApprovalPrompt: (action) => `Permets "${action}"?`,
    startGreeting: "Hola! En què et puc ajudar?",
    syncDone: "Configuració actualitzada.",
    syncEmpty: "No hi ha res pendent de restaurar.",
    syncCooldown: (sec) => `Ja s'ha actualitzat fa poc. Torna-ho a provar d'aquí a ${sec}s.`,
    watchPausedNotice: (label) =>
      `He aturat el seguiment "${label}" perquè no he pogut consultar la informació. Vols que ho torni a provar?`,
    routinePausedNotice: (label) =>
      `He pausat la rutina "${label}" perquè no ha pogut funcionar diverses vegades seguides. Vols que ho revisi?`,
    configSaveFailed: "No s'han pogut desar els canvis. Torna-ho a provar.",
  },
  es: {
    presenceThinking: "Pensando…",
    presenceSearching: "Buscando…",
    presenceWorking: "Trabajando…",
    presenceTranscribing: "Escuchando audio…",
    presenceCompacting: "Resumiendo conversación…",
    presenceWaitingReply: "Esperando tu respuesta",
    presenceWaitingApproval: "Esperando confirmación",
    errorTurnLimit: "Esto ha llevado más pasos de lo esperado. Envía otro mensaje si quieres que siga.",
    errorNoModel: "Ahora mismo no estoy disponible. Inténtalo más tarde.",
    errorContextOverflow: "Esta conversación se ha hecho demasiado larga. Inténtalo de nuevo o empieza un tema nuevo.",
    errorQuota: "He llegado al límite de uso por ahora. Inténtalo más tarde.",
    errorQuotaRetryAt: (time) => `He llegado al límite de uso por ahora. Puedes volver a intentarlo a partir de las ${time}.`,
    errorAuth: "Tengo problemas para conectarme ahora mismo. Inténtalo más tarde.",
    errorRateLimit: "Estoy un poco saturado ahora mismo. Inténtalo en un minuto.",
    errorTransient: "Pequeño fallo temporal. Inténtalo en un momento.",
    errorOther: "Lo siento, no he podido terminar eso ahora mismo. Inténtalo de nuevo.",
    errorDailyLimit: "He llegado al límite de uso de hoy. Podemos seguir mañana.",
    presencePaused: "En pausa",
    presenceUnavailable: "No disponible",
    presenceTooLong: "Conversación larga",
    presenceLimitReached: "Límite de uso",
    presenceConnectionIssue: "Error de conexión",
    presenceBusy: "Ocupado",
    presenceHiccup: "Fallo temporal",
    presenceCouldNotFinish: "No se pudo terminar",
    allowAlways: "Permitir siempre",
    allowPrefix: "Permitido",
    alwaysAllowEnabled: (label) => `Permitido siempre: ${label}`,
    approveLabel: "Aceptar",
    denyLabel: "Cancelar",
    fullDetailsAbove: "Tienes todos los detalles en el mensaje de arriba.",
    defaultApprovalPrompt: (action) => `¿Permites "${action}"?`,
    startGreeting: "¡Hola! ¿En qué te puedo ayudar?",
    syncDone: "Ajustes actualizados.",
    syncEmpty: "No hay nada pendiente de restaurar.",
    syncCooldown: (sec) => `Ya se actualizó hace poco. Inténtalo en ${sec}s.`,
    watchPausedNotice: (label) =>
      `He detenido el seguimiento "${label}" porque no pude consultar la información. ¿Quieres que lo vuelva a intentar?`,
    routinePausedNotice: (label) =>
      `He pausado la rutina "${label}" porque falló varias veces seguidas. ¿Quieres que lo revise?`,
    configSaveFailed: "No se pudieron guardar los cambios. Inténtalo de nuevo.",
  },
  en: {
    presenceThinking: "Thinking…",
    presenceSearching: "Searching…",
    presenceWorking: "Working…",
    presenceTranscribing: "Listening to audio…",
    presenceCompacting: "Summarizing conversation…",
    presenceWaitingReply: "Waiting for your reply",
    presenceWaitingApproval: "Waiting for approval",
    errorTurnLimit: "That took more steps than expected. Send another message if you want me to keep going.",
    errorNoModel: "I'm not available right now. Please try again later.",
    errorContextOverflow: "This conversation got too long for me to hold in mind at once. Please try again or start a fresh topic.",
    errorQuota: "I've reached my usage limit for now. Please try again later.",
    errorQuotaRetryAt: (time) => `I've reached my usage limit for now. You can try again after ${time}.`,
    errorAuth: "I'm having trouble connecting right now. Please try again later.",
    errorRateLimit: "I'm a bit busy right now. Please try again in a minute.",
    errorTransient: "Temporary hiccup. Please try again in a moment.",
    errorOther: "Sorry, I couldn't finish that right now. Please try again.",
    errorDailyLimit: "I've reached today's usage limit. We can continue tomorrow.",
    presencePaused: "Paused",
    presenceUnavailable: "Unavailable",
    presenceTooLong: "Conversation too long",
    presenceLimitReached: "Usage limit reached",
    presenceConnectionIssue: "Connection issue",
    presenceBusy: "Busy right now",
    presenceHiccup: "Temporary hiccup",
    presenceCouldNotFinish: "Couldn't finish",
    allowAlways: "Always allow",
    allowPrefix: "Allow",
    alwaysAllowEnabled: (label) => `Always allow enabled: ${label}`,
    approveLabel: "Approve",
    denyLabel: "Deny",
    fullDetailsAbove: "Full details in the message above.",
    defaultApprovalPrompt: (action) => `Allow "${action}"?`,
    startGreeting: "Hi! How can I help you?",
    syncDone: "Settings refreshed.",
    syncEmpty: "Nothing to refresh right now.",
    syncCooldown: (sec) => `Already refreshed recently. Try again in ${sec}s.`,
    watchPausedNotice: (label) =>
      `I paused the "${label}" check because I couldn't fetch the info. Want me to try again?`,
    routinePausedNotice: (label) =>
      `I paused the "${label}" routine because it failed several times in a row. Want me to look into it?`,
    configSaveFailed: "Could not save changes. Please try again.",
  },
};

export function getSystemMessages(locale: BotLocale = "en"): SystemMessages {
  return MESSAGES[locale];
}
