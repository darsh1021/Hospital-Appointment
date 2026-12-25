-- Staff "forgot password": a one-time code sent by SMS to the mobile number on their account.
ALTER TYPE "OtpPurpose" ADD VALUE 'STAFF_PASSWORD_RESET';
