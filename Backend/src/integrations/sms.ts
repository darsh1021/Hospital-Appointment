import { env } from "../config/env.js";
import { logger } from "../utils/logger.js";
import { maskPhone } from "../utils/phone.js";

/**
 * Outgoing SMS. One interface, one implementation per provider (MSG91, Twilio, Gupshup… later).
 * India note: transactional SMS must use a DLT-registered sender ID and template; the provider
 * adapter will map our template names to those IDs.
 */
export type SmsMessage = { to: string; template: "OTP"; vars: { code: string; minutes: number } };

export type SmsSender = { send(msg: SmsMessage): Promise<void> };

/** Development only: prints the message to the server log instead of sending it. */
export const consoleSmsSender: SmsSender = {
    async send(msg) {
        logger.info("SMS (not sent: SMS_PROVIDER=console)", {
            to: maskPhone(msg.to),
            text: `${msg.vars.code} is your login code. It expires in ${msg.vars.minutes} minutes. Do not share it.`,
        });
    },
};

export const smsSender = (): SmsSender => {
    switch (env.SMS_PROVIDER) {
        case "console":
            return consoleSmsSender;
    }
};
