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
      [{ text: "📅 Афиша и события", callback_data: "admin:events" }],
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
      title: "✍️ КОНТЕНТ И ИДЕИ\n\nЗдесь будет рабочее место для контент-плана, идей и черновиков.\n\nНа следующем этапе добавим создание черновиков и твоё подтверждение перед публикацией.",
    },
    "admin:events": {
      title: "📅 АФИША И СОБЫТИЯ\n\nЗдесь будет управление календарём мероприятий VIBE и текстами анонсов.\n\nПубликации пока не выполняются.",
    },
    "admin:requests": {
      title: "📩 ОБРАЩЕНИЯ ГОСТЕЙ\n\nРаздел подготовлен. Следующим этапом добавим сохранение обращений и ответы из панели владельца.",
    },
    "admin:settings": {
      title: "⚙️ НАСТРОЙКИ\n\nДоступ владельца проверяется по Telegram ID.\nВнешние действия должны проходить через подтверждение.",
    },
  };

  if (callback.data === "admin:home") {
    await sendAdminPanel(env, chatId);
    return;
  }

  const page = pages[callback.data];
  if (page) {
    await telegram(env, "sendMessage", {
      chat_id: chatId,
      text: page.title,
      reply_markup: {
        inline_keyboard: [[{ text: "⬅️ В панель владельца", callback_data: "admin:home" }]],
      },
    });
  }
}

async function handleCallback(env, callback) {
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

  await telegram(env, "sendMessage", {
    chat_id: chatId,
    text: "Получил сообщение. Выберите раздел в меню или напишите, с чем помочь.",
    reply_markup: guestKeyboard(),
  });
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
