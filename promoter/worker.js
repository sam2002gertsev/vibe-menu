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

function guestKeyboard() {
  return {
    inline_keyboard: [
      [{ text: "Афиша", callback_data: "guest:events" }],
      [{ text: "Адрес и часы работы", callback_data: "guest:info" }],
      [{ text: "Связаться с VIBE", callback_data: "guest:contact" }],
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

async function handleCallback(env, callback) {
  const chatId = callback.message?.chat?.id;
  if (!chatId) return;

  const answer = {
    "guest:events": "Афиша сейчас готовится. Скоро здесь появится расписание событий VIBE.",
    "guest:info": "VIBE Lounge\nХимки, 9 Мая, 8А\nПн–Чт: 13:00–00:00\nПт–Вс: 13:00–02:00",
    "guest:contact": "Напишите сюда свой вопрос — команда VIBE сможет с вами связаться.",
  }[callback.data];

  if (answer) {
    await telegram(env, "answerCallbackQuery", { callback_query_id: callback.id });
    await telegram(env, "sendMessage", { chat_id: chatId, text: answer });
  }
}

async function handleMessage(env, message) {
  const chatId = message.chat?.id;
  const text = (message.text || "").trim();
  if (!chatId || !text) return;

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
    const isAdmin = env.ADMIN_TELEGRAM_ID &&
      String(message.from?.id) === String(env.ADMIN_TELEGRAM_ID);

    await telegram(env, "sendMessage", {
      chat_id: chatId,
      text: isAdmin
        ? "Панель управляющего подключим следующим этапом. Сейчас доступ ограничен и проверен."
        : "Эта команда доступна только управляющему.",
    });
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
      return json({ ok: true, service: "VIBE PROMOTER", mode: "scaffold" });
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
