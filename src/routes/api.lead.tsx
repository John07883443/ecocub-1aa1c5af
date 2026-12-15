import { createFileRoute } from "@tanstack/react-router";
import { saveLeadId, markLeadNotified } from "@/lib/leads.server";
import { checkSpam, HONEYPOT_FIELD } from "@/lib/antispam";

/**
 * POST /api/lead — единственная точка приёма заявок с сайта.
 *
 * Делает две вещи: кладёт заявку в базу на сервере и шлёт уведомление
 * в Telegram. Оба канала независимы — падение одного не отменяет другой,
 * и в ответе видно, что именно сработало.
 *
 * Раньше форма писала в базу напрямую из браузера анонимным ключом, а сюда
 * ходила только за уведомлением. Это означало, что слать записи в базу мог
 * кто угодно в обход сайта. Теперь запись возможна только отсюда.
 *
 * Токен и chat_id Telegram живут в переменных окружения сервера,
 * в код и в браузер они не попадают.
 */

type LeadPayload = {
  formType?: string;
  name?: string;
  phone?: string;
  email?: string;
  message?: string;
  attributionSummary?: string;
  sourcePage?: string;
  projectSlug?: string;
  payload?: unknown;
  /** Отдельное необязательное согласие на звонки и сообщения, в т.ч. от ИИ-помощника. */
  contactConsent?: unknown;
  /** Honeypot: человек его не видит и оставляет пустым. */
  website?: unknown;
  /** Миллисекунды от отрисовки формы до отправки. */
  elapsedMs?: unknown;
};

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const FORM_LABELS: Record<string, string> = {
  contact: "Обратная связь",
  project: "Заявка по проекту",
  presentation: "Запрос презентации",
  callback: "Обратный звонок",
  quiz: "Квиз · подбор проекта",
  dream: "Дом мечты · карта потребностей",
};

/** IP клиента: Caddy кладёт его в X-Forwarded-For (первый адрес — клиент). */
function clientIp(request: Request): string | null {
  const h = request.headers;
  const raw = h.get("x-forwarded-for") ?? h.get("x-real-ip") ?? "";
  const ip = raw.split(",")[0]?.trim().slice(0, 64);
  return ip || null;
}

/**
 * Метки подозрительности. Ничего не блокируют: заявка идёт в базу, в бот и на
 * обзвон как обычно, метки нужны владельцу, чтобы потом решать по фактам.
 */
function suspicionFlags(p: LeadPayload, phone: string, userAgent: string | null): string[] {
  const flags: string[] = [];
  const digits = phone.replace(/\D/g, "").slice(-10);
  const msg = (p.message ?? "").toString();
  const msgDigits = msg.replace(/\D/g, "");
  if (/whatsapp|вацап|ватсап/i.test(msg) && digits.length >= 10 && msgDigits.includes(digits)) {
    flags.push("template_whatsapp_phone");
  }
  if (!userAgent) flags.push("no_user_agent");
  else if (/headless|python|curl|wget|node-fetch|axios|go-http|java\//i.test(userAgent)) {
    flags.push("bot_user_agent");
  }
  return flags;
}

async function notifyTelegram(
  p: LeadPayload,
  name: string,
  phone: string,
  flags: string[] = [],
): Promise<boolean> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return false;

  const lines = [
    `<b>Новая заявка с eco-cub.ru</b>`,
    `Тип: ${esc(FORM_LABELS[p.formType ?? ""] ?? p.formType ?? "—")}`,
    `Имя: ${esc(name)}`,
    `Телефон: ${esc(phone)}`,
  ];
  if (p.email) lines.push(`Email: ${esc(p.email.toString().slice(0, 200))}`);
  if (p.projectSlug) lines.push(`Проект: ${esc(p.projectSlug.toString().slice(0, 100))}`);
  if (p.sourcePage) lines.push(`Страница: ${esc(p.sourcePage.toString().slice(0, 200))}`);
  if (p.message) lines.push(`Сообщение: ${esc(p.message.toString().slice(0, 500))}`);
  lines.push(`Согласие на звонок и сообщения (в т.ч. ИИ): ${p.contactConsent === true ? "да" : "нет"}`);
  if (flags.length) lines.push(`⚠ Похоже на бота: ${esc(flags.join(", "))}`);
  if (p.attributionSummary)
    lines.push(`Источник: ${esc(p.attributionSummary.toString().slice(0, 300))}`);

  // Три попытки с паузой: разовый сбой сети не должен стоить заявки владельцу.
  // Токен в лог не попадает, пишем только код ответа или текст ошибки сети.
  const delays = [0, 1500, 4000];
  for (let attempt = 0; attempt < delays.length; attempt++) {
    if (delays[attempt]) await new Promise((r) => setTimeout(r, delays[attempt]));
    try {
      const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text: lines.join("\n"), parse_mode: "HTML" }),
        signal: AbortSignal.timeout(5000),
      });
      if (res.ok) return true;
      console.error(`Заявки: Telegram ответил ${res.status} (попытка ${attempt + 1}/${delays.length})`);
    } catch (e) {
      console.error(
        `Заявки: Telegram недоступен (попытка ${attempt + 1}/${delays.length}):`,
        (e as Error).message,
      );
    }
  }
  return false;
}

export const Route = createFileRoute("/api/lead")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        let p: LeadPayload;
        try {
          p = (await request.json()) as LeadPayload;
        } catch {
          return Response.json({ ok: false, reason: "bad_json" }, { status: 400 });
        }

        // Антиспам до любой записи: бота не пишем ни в базу, ни в Telegram,
        // но отвечаем «ok», чтобы он не понял, что пойман (см. lib/antispam.ts).
        const verdict = checkSpam({ honeypot: p[HONEYPOT_FIELD], elapsedMs: p.elapsedMs });
        if (verdict.spam) {
          console.warn("Заявки: отброшен спам —", verdict.reason);
          return Response.json({ ok: true, stored: false, notified: false });
        }

        const name = (p.name ?? "").toString().slice(0, 100).trim();
        const phone = (p.phone ?? "").toString().slice(0, 30).trim();
        if (name.length < 2 || phone.length < 5) {
          return Response.json({ ok: false, reason: "invalid" }, { status: 400 });
        }

        const userAgent = request.headers.get("user-agent");
        const flags = suspicionFlags(p, phone, userAgent);
        if (flags.length) console.warn("Заявки: подозрительная заявка —", flags.join(","));

        // Каналы независимы, поэтому запускаем оба и ждём вместе: Telegram
        // ходит по сети, и незачем задерживать на нём ответ форме.
        const [leadId, notified] = await Promise.all([
          saveLeadId({
            formType: p.formType ?? "contact",
            name,
            phone,
            email: p.email ?? null,
            message: p.message ?? null,
            projectSlug: p.projectSlug ?? null,
            sourcePage: p.sourcePage ?? null,
            payload: {
              ...(p.payload && typeof p.payload === "object" ? (p.payload as object) : {}),
              clientIp: clientIp(request),
              userAgent: userAgent?.slice(0, 300) ?? null,
              suspicionFlags: flags,
              contactConsent: p.contactConsent === true,
              contactConsentText: "Согласен на звонок и сообщения, в том числе от ИИ-помощника ЭкоКуба",
            },
          }),
          notifyTelegram(p, name, phone, flags),
        ]);

        const stored = leadId !== null;
        if (stored) await markLeadNotified(leadId, notified);
        if (!notified) console.error("Заявки: уведомление в Telegram НЕ ушло, заявка id=" + leadId);

        // Ошибку отдаём, только если заявка не ушла НИ ОДНИМ путём: тогда
        // человеку надо показать сбой и попросить повторить. Если сработал
        // хотя бы один канал, лид не потерян и форма считается отправленной.
        if (!stored && !notified) {
          return Response.json({ ok: false, stored, notified }, { status: 500 });
        }
        return Response.json({ ok: true, stored, notified });
      },
    },
  },
});
