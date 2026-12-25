import { env } from "../config/env.js";
import { logger } from "../utils/logger.js";
import { maskPhone } from "../utils/phone.js";

/**
 * Outgoing SMS. One interface, one implementation per provider (MSG91, Twilio, Gupshup… later).
 * India note: transactional SMS must use a DLT-registered sender ID and template; the provider
 * adapter will map our template names to those IDs.
 */
/** Each template must be registered on DLT (India) before a real provider can send it. */
export type SmsMessage = {
    to: string;
    template: "OTP" | "PASSWORD_RESET";
    vars: { code: string; minutes: number };
};

/** The exact text of each template (register these on DLT, word for word). */
export const SMS_TEXT: Record<SmsMessage["template"], (v: SmsMessage["vars"]) => string> = {
    OTP: (v) =>
        `${v.code} is your login code. It expires in ${v.minutes} minutes. Do not share it.`,
    PASSWORD_RESET: (v) =>
        `${v.code} is your code to reset your clinic staff password. It expires in ${v.minutes} minutes. If you didn't ask for it, ignore this message.`,
};

export type SmsSender = { send(msg: SmsMessage): Promise<void> };

/** Development only: prints the message to the server log instead of sending it. */
export const consoleSmsSender: SmsSender = {
    async send(msg) {
        logger.info("SMS (not sent: SMS_PROVIDER=console)", {
            to: maskPhone(msg.to),
            text: SMS_TEXT[msg.template](msg.vars),
        });
    },
};

export const smsSender = (): SmsSender => {
    switch (env.SMS_PROVIDER) {
        case "console":
            return consoleSmsSender;
    }
};
