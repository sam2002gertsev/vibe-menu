const TELEGRAM_API = "https://api.telegram.org";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

async function telegram(env, method, payload) {
  if (!env.BOT_TOKEN) throw new Error("BOT_TOKEN is not configured");

  const response = await fetch(`${TELEGRAM_API}/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });

  const result = await response.json();
  if (!response.ok || !result.ok) {
    throw new Error(result.description || `Telegram API error: ${response.status}`);
  }
  return result;
}


async function recordGuestActivity(env, user, action, details = null) {
  if (!env.DB || !user?.id) return;

  const telegramId = String(user.id);
  const username = user.username || null;
  const firstName = user.first_name || null;

  await env.DB.prepare(
    `INSERT INTO guests (telegram_id, username, first_name, created_at, last_seen_at)
     VALUES (?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
     ON CONFLICT(telegram_id) DO UPDATE SET
       username = excluded.username,
       first_name = excluded.first_name,
       last_seen_at = CURRENT_TIMESTAMP`
  ).bind(telegramId, username, firstName).run();

  await env.DB.prepare(
    `INSERT INTO activity_logs (telegram_id, action, details)
     VALUES (?, ?, ?)`
  ).bind(telegramId, action, details).run();
}

async function saveGuestRequest(env, message) {
  const user = message.from || {};
  const body = (message.text || "").trim();
  const result = await env.DB.prepare(
    "INSERT INTO guest_requests (telegram_id, request_type, message, status) VALUES (?, 'general', ?, 'new')"
  ).bind(String(user.id), body).run();
  const requestId = result.meta?.last_row_id;
  const name = [user.first_name, user.last_name].filter(Boolean).join(" ") || "Без имени";
  const username = user.username ? "@" + user.username : "не указан";
  await telegram(env, "sendMessage", {
    chat_id: env.ADMIN_TELEGRAM_ID,
    text: `📩 Новое обращение VIBE #${requestId}\n\nГость: ${name}\nTelegram: ${username}\nID: ${user.id}\n\n${body}`,
  });
  return requestId;
}

async function saveContentDraft(env, title, body) {
  const result = await env.DB.prepare(
    "INSERT INTO content_ideas (title, body, content_type, status) VALUES (?, ?, 'post', 'draft')"
  ).bind(title, body).run();
  return result.meta?.last_row_id;
}

async function sendContentList(env, chatId) {
  const rows = await env.DB.prepare(
    "SELECT id, title, body, status, created_at FROM content_ideas ORDER BY id DESC LIMIT 10"
  ).all();
  if (!rows.results?.length) {
    await telegram(env, "sendMessage", {
      chat_id: chatId,
      text: "Черновиков пока нет. Создай первый командой:\n/draft Заголовок | Текст публикации",
      reply_markup: { inline_keyboard: [[{ text: "⬅️ В панель владельца", callback_data: "admin:home" }]] },
    });
    return;
  }
  for (const item of rows.results) {
    const status = item.status === "approved" ? "Одобрен владельцем" : item.status === "published" ? "Опубликован" : "Черновик";
    const body = item.body || "";
    await telegram(env, "sendMessage", {
      chat_id: chatId,
      text: `✍️ Черновик #${item.id}\nСтатус: ${status}\n\n${item.title}\n\n${body.slice(0, 2500)}`,
      reply_markup: {
        inline_keyboard: [
          ...(item.status === "draft" ? [[{ text: "✅ Одобрить текст", callback_data: `content:approve:${item.id}` }]] : []),
          [{ text: "⬅️ В контент и идеи", callback_data: "admin:content" }],
        ],
      },
    });
  }
}

async function updateContentStatus(env, callback) {
  if (!isAdmin(env, callback.from?.id)) {
    await telegram(env, "answerCallbackQuery", { callback_query_id: callback.id, text: "Нет доступа", show_alert: true });
    return;
  }
  const parts = (callback.data || "").split(":");
  const id = Number(parts[2]);
  if (!Number.isInteger(id) || parts[1] !== "approve") return;
  await env.DB.prepare(
    "UPDATE content_ideas SET status = 'approved', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'draft'"
  ).bind(id).run();
  await telegram(env, "answerCallbackQuery", { callback_query_id: callback.id, text: "Черновик одобрен" });
  await telegram(env, "sendMessage", {
    chat_id: callback.message.chat.id,
    text: `Черновик #${id} одобрен. Он сохранён, но не опубликован.`,
  });
}

async function saveEvent(env, title, startsAt, description) {
  const result = await env.DB.prepare(
    "INSERT INTO events (title, description, starts_at, status) VALUES (?, ?, ?, 'draft')"
  ).bind(title, description, startsAt).run();
  return result.meta?.last_row_id;
}

async function sendEventsList(env, chatId) {
  const rows = await env.DB.prepare(
    "SELECT id, title, description, starts_at, status FROM events ORDER BY id DESC LIMIT 10"
  ).all();
  if (!rows.results?.length) {
    await telegram(env, "sendMessage", {
      chat_id: chatId,
      text: "Событий пока нет. Создай первое командой:\n/event Название | ГГГГ-ММ-ДД ЧЧ:ММ | Описание",
      reply_markup: { inline_keyboard: [[{ text: "⬅️ В панель владельца", callback_data: "admin:home" }]] },
    });
    return;
  }
  for (const item of rows.results) {
    const status = item.status === "approved" ? "Одобрено владельцем" : item.status === "published" ? "Опубликовано" : "Черновик";
    await telegram(env, "sendMessage", {
      chat_id: chatId,
      text: `📅 Событие #${item.id}\nСтатус: ${status}\nДата и время: ${item.starts_at || "не указаны"}\n\n${item.title}\n\n${item.description || ""}`,
      reply_markup: {
        inline_keyboard: [
          ...(item.status === "draft" ? [[{ text: "✅ Одобрить событие", callback_data: `event:approve:${item.id}` }]] : []),
          [{ text: "⬅️ В афишу и события", callback_data: "admin:events" }],
        ],
      },
    });
  }
}

async function updateEvent(env, id, title, startsAt, description) {
  const result = await env.DB.prepare(
    "UPDATE events SET title = ?, starts_at = ?, description = ?, status = 'draft', updated_at = CURRENT_TIMESTAMP WHERE id = ?"
  ).bind(title, startsAt, description, id).run();
  return result.meta?.changes || 0;
}

async function updateEventStatus(env, callback) {
  if (!isAdmin(env, callback.from?.id)) {
    await telegram(env, "answerCallbackQuery", { callback_query_id: callback.id, text: "Нет доступа", show_alert: true });
    return;
  }
  const parts = (callback.data || "").split(":");
  const id = Number(parts[2]);
  if (!Number.isInteger(id) || parts[1] !== "approve") return;
  await env.DB.prepare(
    "UPDATE events SET status = 'approved', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'draft'"
  ).bind(id).run();
  await telegram(env, "answerCallbackQuery", { callback_query_id: callback.id, text: "Событие одобрено" });
  await telegram(env, "sendMessage", {
    chat_id: callback.message.chat.id,
    text: `Событие #${id} одобрено. Оно сохранено, но нигде не опубликовано.`,
  });
}

const VIBE_CHANNEL = "@VIBELOUNGE_KHIMKI";

async function sendPublicationList(env, chatId) {
  const [posts, events] = await Promise.all([
    env.DB.prepare("SELECT id, title, body FROM content_ideas WHERE status = 'approved' ORDER BY id DESC LIMIT 10").all(),
    env.DB.prepare("SELECT id, title, description, starts_at FROM events WHERE status = 'approved' ORDER BY starts_at ASC LIMIT 10").all(),
  ]);

  const items = [
    ...(posts.results || []).map(item => ({ kind: "content", ...item })),
    ...(events.results || []).map(item => ({ kind: "event", ...item })),
  ];
  if (!items.length) {
    await telegram(env, "sendMessage", {
      chat_id: chatId,
      text: "Пока нет одобренных материалов для публикации. Сначала одобри черновик или событие.",
      reply_markup: { inline_keyboard: [[{ text: "⬅️ В панель владельца", callback_data: "admin:home" }]] },
    });
    return;
  }

  for (const item of items) {
    const isEvent = item.kind === "event";
    const text = isEvent
      ? `📅 Событие #${item.id}\n${item.title}\n${item.starts_at || "Дата не указана"}\n\n${item.description || ""}`
      : `✍️ Материал #${item.id}\n${item.title}\n\n${item.body || ""}`;
    await telegram(env, "sendMessage", {
      chat_id: chatId,
      text: text.slice(0, 3900),
      reply_markup: { inline_keyboard: [[
        { text: "👁 Предпросмотр", callback_data: `pub:${item.kind}:${item.id}:preview` },
      ], [{ text: "⬅️ В публикации", callback_data: "admin:publish" }]] },
    });
  }
}

async function previewPublication(env, callback, kind, id) {
  const table = kind === "content" ? "content_ideas" : "events";
  const item = await env.DB.prepare(
    `SELECT id, title, body, description, starts_at, status FROM ${table} WHERE id = ?`
  ).bind(id).first();

  if (!item || item.status !== "approved") {
    await telegram(env, "answerCallbackQuery", { callback_query_id: callback.id, text: "Материал не найден или ещё не одобрен.", show_alert: true });
    return;
  }

  const isEvent = kind === "event";
  const publicationText = isEvent
    ? `📅 ${item.title}\n\nДата и время: ${item.starts_at || "не указаны"}\n\n${item.description || ""}`
    : `${item.title}\n\n${item.body || ""}`;

  await telegram(env, "answerCallbackQuery", { callback_query_id: callback.id });
  await telegram(env, "sendMessage", {
    chat_id: callback.message.chat.id,
    text: `👁 ПРЕДПРОСМОТР ПУБЛИКАЦИИ\n\nКанал: ${VIBE_CHANNEL}\nТип: ${isEvent ? "Событие" : "Материал"}\nID: #${id}\n\n──────────────\n${publicationText.slice(0, 3500)}\n──────────────\n\nПроверь содержание и соответствие требованиям закона перед отправкой.`,
    reply_markup: { inline_keyboard: [
      [{ text: "🚀 Опубликовать", callback_data: `pub:${kind}:${id}:send` }],
      [{ text: "❌ Отмена", callback_data: "admin:publish" }],
    ] },
  });
}

async function publishApprovedItem(env, callback, kind, id) {
  if (!isAdmin(env, callback.from?.id)) {
    await telegram(env, "answerCallbackQuery", { callback_query_id: callback.id, text: "Нет доступа", show_alert: true });
    return;
  }
  const table = kind === "content" ? "content_ideas" : "events";
  const item = await env.DB.prepare(
    `SELECT id, title, body, description, starts_at, status FROM ${table} WHERE id = ?`
  ).bind(id).first();

  if (!item || item.status !== "approved") {
    await telegram(env, "answerCallbackQuery", { callback_query_id: callback.id, text: "Материал не найден, уже опубликован или не одобрен.", show_alert: true });
    return;
  }

  const isEvent = kind === "event";
  const publicationText = isEvent
    ? `📅 ${item.title}\n\nДата и время: ${item.starts_at || "не указаны"}\n\n${item.description || ""}`
    : `${item.title}\n\n${item.body || ""}`;

  try {
    await telegram(env, "sendMessage", {
      chat_id: VIBE_CHANNEL,
      text: publicationText.slice(0, 4000),
      link_preview_options: { is_disabled: false },
    });
    await env.DB.prepare(
      `UPDATE ${table} SET status = 'published', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'approved'`
    ).bind(id).run();
    await telegram(env, "answerCallbackQuery", { callback_query_id: callback.id, text: "Опубликовано в канале VIBE." });
    await telegram(env, "sendMessage", {
      chat_id: callback.message.chat.id,
      text: `✅ ${isEvent ? "Событие" : "Материал"} #${id} отправлен в ${VIBE_CHANNEL}.`,
      reply_markup: { inline_keyboard: [[{ text: "📂 Другие публикации", callback_data: "admin:publish" }]] },
    });
  } catch (error) {
    await telegram(env, "answerCallbackQuery", { callback_query_id: callback.id, text: "Не удалось опубликовать. Проверь права бота и канал.", show_alert: true });
  }
}

async function sendRequestsList(env, chatId) {
  const rows = await env.DB.prepare(
    "SELECT id, telegram_id, message, status, created_at FROM guest_requests ORDER BY id DESC LIMIT 10"
  ).all();
  if (!rows.results?.length) {
    await telegram(env, "sendMessage", {
      chat_id: chatId,
      text: "📩 Обращений пока нет.",
      reply_markup: { inline_keyboard: [[{ text: "⬅️ В панель владельца", callback_data: "admin:home" }]] },
    });
    return;
  }
  for (const item of rows.results) {
    const status = item.status === "new" ? "Новое" : item.status === "in_progress" ? "В работе" : "Закрыто";
    const shortMessage = item.message.length > 700 ? item.message.slice(0, 700) + "…" : item.message;
    await telegram(env, "sendMessage", {
      chat_id: chatId,
      text: `📩 Обращение #${item.id}\nСтатус: ${status}\nГость ID: ${item.telegram_id}\n\n${shortMessage}`,
      reply_markup: {
        inline_keyboard: [
          [
            { text: "🟡 В работу", callback_data: `req:${item.id}:in_progress` },
            { text: "🟢 Закрыть", callback_data: `req:${item.id}:closed` },
          ],
          [{ text: "⬅️ В панель владельца", callback_data: "admin:home" }],
        ],
      },
    });
  }
}

async function updateRequestStatus(env, callback) {
  if (!isAdmin(env, callback.from?.id)) {
    await telegram(env, "answerCallbackQuery", { callback_query_id: callback.id, text: "Нет доступа", show_alert: true });
    return;
  }
  const parts = (callback.data || "").split(":");
  const requestId = Number(parts[1]);
  const status = parts[2];
  if (!Number.isInteger(requestId) || !["in_progress", "closed"].includes(status)) return;
  await env.DB.prepare(
    "UPDATE guest_requests SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?"
  ).bind(status, requestId).run();
  await telegram(env, "answerCallbackQuery", { callback_query_id: callback.id, text: status === "closed" ? "Обращение закрыто" : "Взято в работу" });
  await telegram(env, "sendMessage", {
    chat_id: callback.message.chat.id,
    text: `Обращение #${requestId}: ${status === "closed" ? "закрыто" : "в работе"}.`,
  });
}

async function getRealSummary(env) {
  if (!env.DB) {
    return "📊 СВОДКА VIBE\\n\\nБаза данных пока не подключена к Worker.";
  }

  const [guests, today, activity] = await Promise.all([
    env.DB.prepare("SELECT COUNT(*) AS count FROM guests").first(),
    env.DB.prepare("SELECT COUNT(*) AS count FROM guests WHERE date(created_at) = date('now')").first(),
    env.DB.prepare("SELECT COUNT(*) AS count FROM activity_logs WHERE date(created_at) = date('now')").first(),
  ]);

  return [
    "📊 СВОДКА VIBE",
    "",
    `Всего пользователей бота: ${guests?.count ?? 0}`,
    `Новых пользователей сегодня: ${today?.count ?? 0}`,
    `Действий сегодня: ${activity?.count ?? 0}`,
    "",
    "Выручка и посещения заведения пока не подключены к источнику данных.",
  ].join("\n");
}

function isAdmin(env, userId) {
  return Boolean(env.ADMIN_TELEGRAM_ID) &&
    String(userId) === String(env.ADMIN_TELEGRAM_ID);
}

function guestKeyboard() {
  return {
    inline_keyboard: [
      [{ text: "Афиша", callback_data: "guest:events" }],
      [{ text: "Адрес и часы работы", callback_data: "guest:info" }],
      [{ text: "Связаться с VIBE", callback_data: "guest:contact" }],
    ],
  };
}

function adminKeyboard() {
  return {
    inline_keyboard: [
      [{ text: "📊 Сводка", callback_data: "admin:summary" }],
      [{ text: "✍️ Контент и идеи", callback_data: "admin:content" }],
      [{ text: "📅 Афиша и события", callback_data: "admin:events" }],\n      [{ text: "📢 Публикации", callback_data: "admin:publish" }],
      [{ text: "📩 Обращения гостей", callback_data: "admin:requests" }],
      [{ text: "⚙️ Настройки", callback_data: "admin:settings" }],
    ],
  };
}

async function sendGuestStart(env, chatId, firstName = "") {
  const greeting = firstName ? `, ${firstName}` : "";
  await telegram(env, "sendMessage", {
    chat_id: chatId,
    text: `Привет${greeting}! Это VIBE Lounge в Химках. Чем помочь?`,
    reply_markup: guestKeyboard(),
  });
}

async function sendAdminPanel(env, chatId) {
  await telegram(env, "sendMessage", {
    chat_id: chatId,
    text: "VIBE PROMOTER — панель владельца\n\nВыбери нужный раздел. Пока это первый рабочий интерфейс: публикации и другие внешние действия без твоего подтверждения выполняться не будут.",
    reply_markup: adminKeyboard(),
  });
}

async function handleAdminCallback(env, callback) {
  const chatId = callback.message?.chat?.id;

  if (!isAdmin(env, callback.from?.id)) {
    await telegram(env, "answerCallbackQuery", {
      callback_query_id: callback.id,
      text: "Нет доступа",
      show_alert: true,
    });
    return;
  }

  await telegram(env, "answerCallbackQuery", { callback_query_id: callback.id });
  await recordGuestActivity(env, callback.from, "admin_callback", callback.data || null);

  const pages = {
    "admin:summary": {
      title: await getRealSummary(env),
    },
    "admin:content": {
      title: "✍️ КОНТЕНТ И ИДЕИ\n\nСоздание черновика: отправь команду\n/draft Заголовок | Текст публикации\n\nЧерновик сохранится в базе. Одобрение меняет только статус — публикации автоматически нет.",
    },
    "admin:events": {
      title: "📅 АФИША И СОБЫТИЯ\n\nСоздать: /event Название | ГГГГ-ММ-ДД ЧЧ:ММ | Описание\nИзменить: /event_edit ID | Новое название | ГГГГ-ММ-ДД ЧЧ:ММ | Новое описание\n\nПосле изменения событие снова станет черновиком и потребует одобрения. Одобрение не публикует его автоматически.",
    },
    "admin:publish": {\n      title: "📢 ПУБЛИКАЦИИ\\n\\nЗдесь собраны одобренные материалы и события. Выбери предпросмотр, проверь текст и нажми «Опубликовать» только после проверки.\\n\\nПубликуются только материалы со статусом «Одобрено владельцем»."\n    },\n    "admin:requests": {
      title: "📩 ОБРАЩЕНИЯ ГОСТЕЙ",
    },
    "admin:settings": {
      title: "⚙️ НАСТРОЙКИ\n\nДоступ владельца проверяется по Telegram ID.\nВнешние действия должны проходить через подтверждение.",
    },
  };

  if (callback.data === "admin:home") {
    await sendAdminPanel(env, chatId);
    return;
  }

  if (callback.data === "admin:publish") {
    await sendPublicationList(env, chatId);
    return;
  }

  if (callback.data === "admin:requests") {
    await sendRequestsList(env, chatId);
    return;
  }

  if (callback.data === "admin:content:list") {
    await sendContentList(env, chatId);
    return;
  }

  if (callback.data === "admin:events:list") {
    await sendEventsList(env, chatId);
    return;
  }

  const page = pages[callback.data];
  if (page) {
    await telegram(env, "sendMessage", {
      chat_id: chatId,
      text: page.title,
      reply_markup: {
        inline_keyboard: [
          ...(callback.data === "admin:content" ? [[{ text: "📂 Мои черновики", callback_data: "admin:content:list" }]] : []),
          ...(callback.data === "admin:events" ? [[{ text: "📂 Список событий", callback_data: "admin:events:list" }]] : []),
          [{ text: "⬅️ В панель владельца", callback_data: "admin:home" }],
        ],
      },
    });
  }
}

async function handleCallback(env, callback) {
  if (typeof callback.data === "string" && callback.data.startsWith("pub:")) {
    if (!isAdmin(env, callback.from?.id)) {
      await telegram(env, "answerCallbackQuery", { callback_query_id: callback.id, text: "Нет доступа", show_alert: true });
      return;
    }
    const parts = callback.data.split(":");
    const kind = parts[1];
    const id = Number(parts[2]);
    const action = parts[3];
    if (!["content", "event"].includes(kind) || !Number.isInteger(id) || id < 1) return;
    if (action === "preview") {
      await previewPublication(env, callback, kind, id);
      return;
    }
    if (action === "send") {
      await publishApprovedItem(env, callback, kind, id);
      return;
    }
  }
  if (typeof callback.data === "string" && callback.data.startsWith("req:")) {
    await updateRequestStatus(env, callback);
    return;
  }
  if (typeof callback.data === "string" && callback.data.startsWith("content:")) {
    await updateContentStatus(env, callback);
    return;
  }
  if (typeof callback.data === "string" && callback.data.startsWith("event:")) {
    await updateEventStatus(env, callback);
    return;
  }
  if (typeof callback.data === "string" && callback.data.startsWith("admin:")) {
    await handleAdminCallback(env, callback);
    return;
  }

  const chatId = callback.message?.chat?.id;
  if (!chatId) return;
  await recordGuestActivity(env, callback.from, "guest_callback", callback.data || null);

  const answer = {
    "guest:events": "Афиша сейчас готовится. Скоро здесь появится расписание событий VIBE.",
    "guest:info": "VIBE Lounge\nХимки, 9 Мая, 8А\nПн–Чт: 13:00–00:00\nПт–Вс: 13:00–02:00",
    "guest:contact": "Напишите сюда свой вопрос — команда VIBE сможет с вами связаться.",
  }[callback.data];

  await telegram(env, "answerCallbackQuery", { callback_query_id: callback.id });
  if (answer) {
    await telegram(env, "sendMessage", { chat_id: chatId, text: answer });
  }
}

async function handleMessage(env, message) {
  const chatId = message.chat?.id;
  const text = (message.text || "").trim();
  if (!chatId || !text) return;
  await recordGuestActivity(env, message.from, "message", text.startsWith("/") ? text.split(" ")[0] : "text_message");

  if (text === "/start" || text.startsWith("/start ")) {
    await sendGuestStart(env, chatId, message.from?.first_name || "");
    return;
  }

  if (text.startsWith("/event_edit")) {
    if (!isAdmin(env, message.from?.id)) {
      await telegram(env, "sendMessage", { chat_id: chatId, text: "Редактировать события может только владелец." });
      return;
    }
    const parts = text.slice("/event_edit".length).trim().split("|");
    if (parts.length < 4) {
      await telegram(env, "sendMessage", {
        chat_id: chatId,
        text: "Формат команды:\\n/event_edit ID | Новое название | ГГГГ-ММ-ДД ЧЧ:ММ | Новое описание",
      });
      return;
    }
    const id = Number(parts[0].trim());
    const title = parts[1].trim();
    const startsAt = parts[2].trim();
    const description = parts.slice(3).join("|").trim();
    if (!Number.isInteger(id) || id < 1 || !title || !description ||
        !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(startsAt) ||
        title.length > 180 || description.length > 3000) {
      await telegram(env, "sendMessage", {
        chat_id: chatId,
        text: "Проверь ID, дату, время и длину текста. Формат даты: 2026-12-25 19:00.",
      });
      return;
    }
    try {
      const changes = await updateEvent(env, id, title, startsAt, description);
      await telegram(env, "sendMessage", {
        chat_id: chatId,
        text: changes
          ? `✏️ Событие #${id} обновлено и возвращено в черновики. Нужно одобрить его заново.`
          : `Событие #${id} не найдено.`,
        reply_markup: { inline_keyboard: [[{ text: "📂 Список событий", callback_data: "admin:events:list" }]] },
      });
    } catch (error) {
      await telegram(env, "sendMessage", { chat_id: chatId, text: "Не удалось изменить событие. Проверь подключение D1." });
    }
    return;
  }

  if (text.startsWith("/event")) {
    if (!isAdmin(env, message.from?.id)) {
      await telegram(env, "sendMessage", { chat_id: chatId, text: "Создавать события может только владелец." });
      return;
    }
    const parts = text.slice(6).trim().split("|");
    if (parts.length < 3 || !parts[0].trim() || !parts[1].trim() || !parts.slice(2).join("|").trim()) {
      await telegram(env, "sendMessage", {
        chat_id: chatId,
        text: "Формат команды:\n/event Название | ГГГГ-ММ-ДД ЧЧ:ММ | Описание",
      });
      return;
    }
    const title = parts[0].trim();
    const startsAt = parts[1].trim();
    const description = parts.slice(2).join("|").trim();
    if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(startsAt) || title.length > 180 || description.length > 3000) {
      await telegram(env, "sendMessage", { chat_id: chatId, text: "Проверь дату, время и длину текста. Формат даты: 2026-12-25 19:00." });
      return;
    }
    try {
      const id = await saveEvent(env, title, startsAt, description);
      await telegram(env, "sendMessage", {
        chat_id: chatId,
        text: `✅ Событие #${id} сохранено как черновик. Оно ещё не одобрено и нигде не опубликовано.`,
        reply_markup: { inline_keyboard: [[{ text: "📂 Открыть список событий", callback_data: "admin:events:list" }]] },
      });
    } catch (error) {
      await telegram(env, "sendMessage", { chat_id: chatId, text: "Не удалось сохранить событие. Проверь подключение D1." });
    }
    return;
  }

  if (text.startsWith("/draft")) {
    if (!isAdmin(env, message.from?.id)) {
      await telegram(env, "sendMessage", { chat_id: chatId, text: "Создавать черновики может только владелец." });
      return;
    }
    const payload = text.slice(6).trim();
    const separator = payload.indexOf("|");
    if (separator < 1 || !payload.slice(separator + 1).trim()) {
      await telegram(env, "sendMessage", {
        chat_id: chatId,
        text: "Формат команды:\\n/draft Заголовок | Полный текст публикации",
      });
      return;
    }
    const title = payload.slice(0, separator).trim();
    const body = payload.slice(separator + 1).trim();
    if (title.length > 180 || body.length > 3500) {
      await telegram(env, "sendMessage", { chat_id: chatId, text: "Слишком длинный заголовок или текст. Сократи и попробуй снова." });
      return;
    }
    try {
      const id = await saveContentDraft(env, title, body);
      await telegram(env, "sendMessage", {
        chat_id: chatId,
        text: `✅ Черновик #${id} сохранён в базе.\n\nОн ещё не одобрен и нигде не опубликован.`,
        reply_markup: { inline_keyboard: [[{ text: "📂 Открыть черновики", callback_data: "admin:content:list" }]] },
      });
    } catch (error) {
      await telegram(env, "sendMessage", { chat_id: chatId, text: "Не удалось сохранить черновик. Проверь подключение D1." });
    }
    return;
  }

  if (text === "/help") {
    await telegram(env, "sendMessage", {
      chat_id: chatId,
      text: "Доступные команды: /start — главное меню, /help — помощь.",
      reply_markup: guestKeyboard(),
    });
    return;
  }

  if (text === "/admin") {
    if (!isAdmin(env, message.from?.id)) {
      await telegram(env, "sendMessage", {
        chat_id: chatId,
        text: "Эта команда доступна только владельцу.",
      });
      return;
    }
    await sendAdminPanel(env, chatId);
    return;
  }

  if (!env.DB) {
    await telegram(env, "sendMessage", {
      chat_id: chatId,
      text: "Сейчас не получается сохранить обращение. Попробуйте немного позже.",
    });
    return;
  }

  try {
    const requestId = await saveGuestRequest(env, message);
    await recordGuestActivity(env, message.from, "guest_request", String(requestId));
    await telegram(env, "sendMessage", {
      chat_id: chatId,
      text: "Спасибо! Обращение передано команде VIBE. Мы свяжемся с вами, когда сможем ответить.",
      reply_markup: guestKeyboard(),
    });
  } catch (error) {
    await telegram(env, "sendMessage", {
      chat_id: chatId,
      text: "Не удалось передать сообщение. Попробуйте ещё раз чуть позже.",
    });
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/") {
      return json({ ok: true, service: "VIBE PROMOTER", mode: "d1-guest-tracking-v1", database_binding: Boolean(env.DB) });
    }

    if (request.method !== "POST" || url.pathname !== "/telegram") {
      return json({ ok: false, error: "Not found" }, 404);
    }

    if (!env.WEBHOOK_SECRET) {
      return json({ ok: false, error: "Webhook secret is not configured" }, 503);
    }
    if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET) {
      return json({ ok: false, error: "Unauthorized" }, 401);
    }

    try {
      const update = await request.json();

      if (update.callback_query) {
        await handleCallback(env, update.callback_query);
      } else if (update.message) {
        await handleMessage(env, update.message);
      }

      return json({ ok: true });
    } catch (error) {
      // Do not log request bodies or secrets; Telegram retries failed webhook deliveries.
      return json({ ok: false, error: "Webhook processing failed" }, 500);
    }
  },
};
