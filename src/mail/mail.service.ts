import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';

@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);
  private transporter: nodemailer.Transporter | null = null;
  private isSmtpConfigured = false;

  constructor(private readonly config: ConfigService) {
    this.initTransporter();
  }

  private initTransporter() {
    const host = this.config.get<string>('SMTP_HOST') || 'smtp.gmail.com';
    const port = Number(this.config.get<string>('SMTP_PORT')) || 587;
    const secure = this.config.get<string>('SMTP_SECURE') === 'true';
    const user = this.config.get<string>('SMTP_USER');
    const pass = this.config.get<string>('SMTP_PASS');

    if (user && pass && user.trim() !== '' && pass.trim() !== '') {
      try {
        const cleanUser = user.trim();
        // Automatically strips any spaces if copied directly from Google App Passwords (e.g., 'abcd efgh ijkl mnop')
        const cleanPass = pass.trim().replace(/\s+/g, '');

        if (host.includes('gmail') || cleanUser.endsWith('@gmail.com')) {
          this.transporter = nodemailer.createTransport({
            service: 'gmail',
            auth: { user: cleanUser, pass: cleanPass },
          });
          this.logger.log(`Gmail SMTP transporter initialized for: ${cleanUser}`);
        } else {
          this.transporter = nodemailer.createTransport({
            host,
            port,
            secure,
            auth: { user: cleanUser, pass: cleanPass },
          });
          this.logger.log(`Custom SMTP configured for ${cleanUser} via ${host}:${port}`);
        }

        this.isSmtpConfigured = true;
      } catch (err: any) {
        this.logger.error(`Failed to initialize SMTP transporter: ${err.message}`);
        this.transporter = null;
        this.isSmtpConfigured = false;
      }
    } else {
      this.logger.warn('SMTP credentials not fully set (SMTP_PASS required). Operating in development console mode.');
      this.isSmtpConfigured = false;
    }
  }

  async sendOtpEmail(email: string, code: string, type: 'LOGIN' | 'REGISTER' = 'LOGIN'): Promise<boolean> {
    const actionLabel = type === 'REGISTER' ? 'account registration' : 'sign in';
    const fromAddress = this.config.get<string>('SMTP_FROM') || 'Kuber App <mykuberapps@gmail.com>';

    // Always log to console for development visibility and instant testing
    this.logger.log(`\n===================================================`);
    this.logger.log(`🔑 [EMAIL OTP] Action:    ${type} (${actionLabel})`);
    this.logger.log(`📧 [EMAIL OTP] Recipient: ${email}`);
    this.logger.log(`⚡ [EMAIL OTP] CODE:      ${code}`);
    this.logger.log(`⏳ [EMAIL OTP] Expiry:    5 Minutes`);
    this.logger.log(`===================================================\n`);

    if (!this.isSmtpConfigured || !this.transporter) {
      this.logger.warn(`[MAIL] Development mode: Verification code for ${email} is: ${code}`);
      return true; // Return true so dev flows never stall
    }

    const htmlContent = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Kuber Verification Code</title>
</head>
<body style="margin: 0; padding: 0; background-color: #000000; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #FFFFFF;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color: #000000; min-height: 100vh;">
    <tr>
      <td align="center" style="padding: 40px 20px;">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width: 520px; background-color: #0E0E10; border-radius: 20px; border: 1px solid rgba(255,255,255,0.12); overflow: hidden; box-shadow: 0 20px 40px rgba(0,0,0,0.8);">
          
          <!-- Brand Header -->
          <tr>
            <td align="center" style="padding: 36px 30px 20px 30px;">
              <h1 style="margin: 0; font-size: 34px; font-weight: 900; letter-spacing: 2px; color: #FFFFFF;">KUBER</h1>
              <p style="margin: 6px 0 0 0; font-size: 11px; font-weight: 800; letter-spacing: 2.5px; color: #E50914; text-transform: uppercase;">ENTERPRISE STREAMING</p>
            </td>
          </tr>

          <!-- Main Body -->
          <tr>
            <td style="padding: 20px 36px 30px 36px; text-align: center;">
              <h2 style="margin: 0 0 12px 0; font-size: 22px; font-weight: 800; color: #FFFFFF;">Verification Code</h2>
              <p style="margin: 0 0 28px 0; font-size: 14px; line-height: 22px; color: #A1A1AA;">
                Use the 6-digit code below to complete your ${actionLabel}. This verification code is valid for <strong>5 minutes</strong>.
              </p>

              <!-- OTP Display Box -->
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
                <tr>
                  <td align="center">
                    <div style="display: inline-block; background-color: rgba(255, 255, 255, 0.05); border: 2px solid #E50914; border-radius: 14px; padding: 18px 36px; letter-spacing: 12px; font-size: 36px; font-weight: 900; color: #FFFFFF; font-family: monospace;">
                      ${code}
                    </div>
                  </td>
                </tr>
              </table>

              <p style="margin: 28px 0 0 0; font-size: 13px; line-height: 20px; color: #71717A;">
                If you did not request this code, you can safely ignore this email.
              </p>
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="padding: 20px 36px; background-color: #060608; border-top: 1px solid rgba(255,255,255,0.06); text-align: center;">
              <p style="margin: 0; font-size: 11px; font-weight: 600; color: #52525B; letter-spacing: 0.5px;">
                SECURE 256-BIT ENCRYPTION • KUBER MEDIA NETWORK
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>
`;

    try {
      await this.transporter.sendMail({
        from: fromAddress,
        to: email,
        subject: `[KUBER] Your Verification Code: ${code}`,
        text: `Your Kuber verification code is: ${code}. It will expire in 5 minutes.`,
        html: htmlContent,
      });

      this.logger.log(`Email successfully sent to ${email}`);
      return true;
    } catch (err: any) {
      this.logger.error(`Failed to send email to ${email}: ${err.message}`);
      return false;
    }
  }
}
