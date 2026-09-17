import { Get, Delete, Controller, 
  Post, 
  Body, 
  UnauthorizedException, 
  Req, 
  UseGuards, 
  ConflictException, 
  BadRequestException,
  Logger } from '@nestjs/common';
import * as express from 'express';
import { FirebaseService } from '../firebase/firebase.service';
import { JwtService } from '@nestjs/jwt';
import { PrismaService } from '../prisma.service';
import { v4 as uuidv4 } from 'uuid';
import * as crypto from 'crypto';
import { JwtAuthGuard } from './jwt-auth.guard';
import { ReferralService } from '../admin/referral.service';
import { MailService } from '../mail/mail.service';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const OTP_EXPIRY_MS = 5 * 60 * 1000; // 5 minutes
const OTP_COOLDOWN_MS = 60 * 1000;   // 60 seconds

@Controller('auth')
export class AuthController {
  private readonly logger = new Logger(AuthController.name);

  constructor(
    private readonly firebaseService: FirebaseService,
    private readonly jwtService: JwtService,
    private readonly prisma: PrismaService,
    private readonly referralService: ReferralService,
    private readonly mailService: MailService,
  ) {}

  // ---------------------------------------------------------------------------
  // SEND EMAIL OTP (Unified for Login & Register)
  // ---------------------------------------------------------------------------
  @Post('send-otp')
  async sendOtp(
    @Body('email') rawEmail: string,
    @Body('type') type: 'LOGIN' | 'REGISTER' = 'LOGIN',
    @Body('deviceInfo') deviceInfo: any,
    @Req() req: express.Request
  ) {
    if (!rawEmail) {
      throw new BadRequestException('Email address is required');
    }

    const email = rawEmail.trim().toLowerCase();
    if (!EMAIL_REGEX.test(email)) {
      throw new BadRequestException('Please enter a valid email address');
    }

    const ipAddress = req.ip || req.headers['x-forwarded-for']?.toString() || 'unknown';

    // 1. Existence Check based on Type
    const existingUser = await this.prisma.user.findUnique({
      where: { email },
    });

    if (type === 'LOGIN') {
      if (!existingUser) {
        this.logger.warn(`[AUTH] Account not found for ${email}. Halting OTP.`);
        return {
          success: false,
          needsRegistration: true,
          message: 'No account found with this email. Please sign up first.',
        };
      }

      if (existingUser.isBanned) {
        throw new UnauthorizedException(`Account suspended: ${existingUser.banReason || 'Policy violation'}`);
      }
    } else if (type === 'REGISTER') {
      if (existingUser && existingUser.isVerified) {
        return {
          success: false,
          alreadyRegistered: true,
          message: 'An account with this email already exists. Please sign in.',
        };
      }
    }

    // 2. Cooldown Rate Limiting (60 seconds)
    const recentOtp = await this.prisma.otp.findFirst({
      where: {
        email,
        consumed: false,
        createdAt: { gt: new Date(Date.now() - OTP_COOLDOWN_MS) },
      },
    });

    if (recentOtp) {
      throw new BadRequestException('A code was recently sent. Please wait 60 seconds before requesting another.');
    }

    // 3. Invalidate previous unconsumed OTPs for this email
    await this.prisma.otp.updateMany({
      where: { email, consumed: false },
      data: { consumed: true },
    });

    // 4. Generate 6-digit cryptographically secure code
    const code = crypto.randomInt(100000, 1000000).toString();
    const codeHash = crypto.createHash('sha256').update(code).digest('hex');

    // 5. Store OTP in database (5 minutes expiry)
    await this.prisma.otp.create({
      data: {
        email,
        userId: existingUser?.id || null,
        codeHash,
        type: type as any,
        expiresAt: new Date(Date.now() + OTP_EXPIRY_MS),
        maxAttempts: 5,
        ipAddress,
        deviceId: deviceInfo?.deviceId || null,
      },
    });

    // 6. Send Email via MailService
    await this.mailService.sendOtpEmail(email, code, type);

    this.logger.log(`✅ [AUTH] OTP sent to ${email} (${type})`);

    return {
      success: true,
      message: 'Verification code sent to your email.',
    };
  }

  // ---------------------------------------------------------------------------
  // BACKWARDS COMPATIBILITY: INITIATE
  // ---------------------------------------------------------------------------
  @Post('initiate')
  async initiateLogin(
    @Body('email') rawEmail?: string,
    @Body('phoneNumber') phoneNumber?: string,
    @Req() req?: express.Request
  ) {
    if (rawEmail) {
      return this.sendOtp(rawEmail, 'LOGIN', null, req || ({} as any));
    }

    if (phoneNumber) {
      const formattedPhone = `+91${phoneNumber}`;
      const user = await this.prisma.user.findUnique({
        where: { phone: formattedPhone },
      });

      if (!user) {
        return {
          success: false,
          needsRegistration: true,
          message: 'Account not found. Please sign up first.',
        };
      }
      return { success: true };
    }

    throw new BadRequestException('Email is required');
  }

  // ---------------------------------------------------------------------------
  // LOGIN (Email + OTP)
  // ---------------------------------------------------------------------------
  @Post('login')
  async login(
    @Body('email') rawEmail: string,
    @Body('otp') rawOtp: string,
    @Body('token') legacyFirebaseToken: string,
    @Body('deviceInfo') deviceInfo: any,
    @Req() req: express.Request
  ) {
    const ipAddress = req.ip || req.headers['x-forwarded-for']?.toString() || 'unknown';
    const userAgent = req.headers['user-agent'] || deviceInfo?.userAgent || 'unknown';

    // Support email OTP flow (Primary)
    if (rawEmail && rawOtp) {
      const email = rawEmail.trim().toLowerCase();
      const otp = rawOtp.trim();

      // 1. Verify OTP
      const otpRecord = await this.prisma.otp.findFirst({
        where: {
          email,
          consumed: false,
          expiresAt: { gt: new Date() },
        },
        orderBy: { createdAt: 'desc' },
      });

      if (!otpRecord) {
        throw new BadRequestException('Invalid or expired verification code');
      }

      if (otpRecord.attempts >= otpRecord.maxAttempts) {
        throw new BadRequestException('Maximum verification attempts exceeded. Please request a new code.');
      }

      const incomingHash = crypto.createHash('sha256').update(otp).digest('hex');
      if (incomingHash !== otpRecord.codeHash) {
        await this.prisma.otp.update({
          where: { id: otpRecord.id },
          data: { attempts: { increment: 1 } },
        });

        const remaining = otpRecord.maxAttempts - (otpRecord.attempts + 1);
        throw new BadRequestException(
          remaining > 0
            ? `Incorrect code. ${remaining} attempt(s) remaining.`
            : 'Incorrect code. Maximum attempts exceeded. Please request a new code.'
        );
      }

      // Mark OTP consumed
      await this.prisma.otp.update({
        where: { id: otpRecord.id },
        data: { consumed: true },
      });

      // 2. Fetch User
      const user = await this.prisma.user.findUnique({
        where: { email },
        include: { wallet: true },
      });

      if (!user) {
        this.logger.warn(`[AUTH] User not found for ${email} after OTP check.`);
        return {
          success: false,
          needsRegistration: true,
          email,
        };
      }

      // 3. Ban Check
      if (user.isBanned) {
        this.logger.warn(`[AUTH_BLOCKED] Banned user attempted login: ${user.email}`);
        throw new UnauthorizedException(`Account suspended: ${user.banReason || 'Policy violation'}`);
      }

      // 4. Register/Update Device
      const device = await this.prisma.device.upsert({
        where: {
          userId_deviceId: {
            userId: user.id,
            deviceId: deviceInfo?.deviceId || 'unknown_device',
          },
        },
        update: {
          lastSeenAt: new Date(),
          platform: deviceInfo?.platform || 'android',
          ipAddress: ipAddress,
          userAgent: userAgent,
        },
        create: {
          userId: user.id,
          deviceId: deviceInfo?.deviceId || 'unknown_device',
          platform: deviceInfo?.platform || 'android',
          userAgent: userAgent,
          ipAddress: ipAddress,
        },
      });

      // 5. Single Device Enforcement: Revoke previous active sessions
      const revoked = await this.prisma.session.updateMany({
        where: {
          userId: user.id,
          status: 'ACTIVE',
        },
        data: { status: 'REVOKED' },
      });

      // 6. Generate Tokens
      const accessToken = this.jwtService.sign({ sub: user.id, uid: user.uid, email: user.email });
      const refreshToken = uuidv4();

      // 7. Create New Session
      await this.prisma.session.create({
        data: {
          userId: user.id,
          deviceId: device.deviceId,
          accessToken,
          refreshToken,
          expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000), // 7 days
        },
      });

      // 8. Audit Log
      await this.prisma.authLog.create({
        data: {
          userId: user.id,
          event: 'LOGIN_SUCCESS',
          ipAddress: ipAddress,
          userAgent: userAgent,
          metadata: {
            deviceId: device.deviceId,
            revokedSessions: revoked.count,
            authMethod: 'EMAIL_OTP',
          },
        },
      });

      // Ensure 'Watch Later' list exists
      const watchLater = await this.prisma.watchlist.findFirst({
        where: { userId: user.id, title: 'Watch Later' },
      });
      if (!watchLater) {
        await this.prisma.watchlist.create({
          data: { userId: user.id, title: 'Watch Later' },
        });
      }

      this.logger.log(`✅ [AUTH] Login Complete: ${user.email} from ${ipAddress}`);

      return {
        success: true,
        accessToken,
        refreshToken,
        user: {
          id: user.id,
          uid: user.uid || user.id,
          email: user.email,
          phone: user.phone,
          name: user.name,
          balance: user.wallet?.balance || 0,
        },
      };
    }

    // Legacy Firebase token fallback
    if (legacyFirebaseToken) {
      try {
        const decodedToken = await this.firebaseService.verifyIdToken(legacyFirebaseToken);
        const user = await this.prisma.user.findUnique({
          where: { uid: decodedToken.uid },
          include: { wallet: true },
        });

        if (!user) {
          return {
            success: false,
            needsRegistration: true,
            uid: decodedToken.uid,
            phone: decodedToken.phone_number,
          };
        }

        if (user.isBanned) {
          throw new UnauthorizedException(`Account suspended: ${user.banReason || 'Policy violation'}`);
        }

        const device = await this.prisma.device.upsert({
          where: {
            userId_deviceId: {
              userId: user.id,
              deviceId: deviceInfo?.deviceId || 'unknown_device',
            },
          },
          update: {
            lastSeenAt: new Date(),
            platform: deviceInfo?.platform || 'android',
            ipAddress: ipAddress,
            userAgent: userAgent,
          },
          create: {
            userId: user.id,
            deviceId: deviceInfo?.deviceId || 'unknown_device',
            platform: deviceInfo?.platform || 'android',
            userAgent: userAgent,
            ipAddress: ipAddress,
          },
        });

        await this.prisma.session.updateMany({
          where: { userId: user.id, status: 'ACTIVE' },
          data: { status: 'REVOKED' },
        });

        const accessToken = this.jwtService.sign({ sub: user.id, uid: user.uid });
        const refreshToken = uuidv4();

        await this.prisma.session.create({
          data: {
            userId: user.id,
            deviceId: device.deviceId,
            accessToken,
            refreshToken,
            expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
          },
        });

        return {
          success: true,
          accessToken,
          refreshToken,
          user: {
            id: user.id,
            uid: user.uid,
            email: user.email,
            phone: user.phone,
            name: user.name,
            balance: user.wallet?.balance || 0,
          },
        };
      } catch (err) {
        throw new UnauthorizedException('Authentication failed');
      }
    }

    throw new BadRequestException('Email and OTP code are required');
  }

  // ---------------------------------------------------------------------------
  // REGISTER (Email + OTP + Details)
  // ---------------------------------------------------------------------------
  @Post('register')
  async register(
    @Body('email') rawEmail: string,
    @Body('otp') rawOtp: string,
    @Body('name') rawName: string,
    @Body('referralCode') referralCode: string,
    @Body('deviceInfo') deviceInfo: any,
    @Body('token') legacyFirebaseToken: string,
    @Req() req: express.Request
  ) {
    const ipAddress = req.ip || req.headers['x-forwarded-for']?.toString() || 'unknown';
    const userAgent = req.headers['user-agent'] || deviceInfo?.userAgent || 'unknown';

    // Primary: Email OTP Registration
    if (rawEmail && rawOtp && rawName) {
      const email = rawEmail.trim().toLowerCase();
      const otp = rawOtp.trim();
      const name = rawName.trim();

      if (!EMAIL_REGEX.test(email)) {
        throw new BadRequestException('Please enter a valid email address');
      }

      // 1. Verify OTP
      const otpRecord = await this.prisma.otp.findFirst({
        where: {
          email,
          consumed: false,
          expiresAt: { gt: new Date() },
        },
        orderBy: { createdAt: 'desc' },
      });

      if (!otpRecord) {
        throw new BadRequestException('Invalid or expired verification code');
      }

      if (otpRecord.attempts >= otpRecord.maxAttempts) {
        throw new BadRequestException('Maximum verification attempts exceeded. Please request a new code.');
      }

      const incomingHash = crypto.createHash('sha256').update(otp).digest('hex');
      if (incomingHash !== otpRecord.codeHash) {
        await this.prisma.otp.update({
          where: { id: otpRecord.id },
          data: { attempts: { increment: 1 } },
        });
        const remaining = otpRecord.maxAttempts - (otpRecord.attempts + 1);
        throw new BadRequestException(
          remaining > 0
            ? `Incorrect code. ${remaining} attempt(s) remaining.`
            : 'Incorrect code. Maximum attempts exceeded. Please request a new code.'
        );
      }

      // Mark OTP as consumed
      await this.prisma.otp.update({
        where: { id: otpRecord.id },
        data: { consumed: true },
      });

      // 2. Check if user already exists
      const existingUser = await this.prisma.user.findUnique({
        where: { email },
      });

      if (existingUser && existingUser.isVerified) {
        throw new ConflictException('An account with this email already exists. Please sign in.');
      }

      const uniqueCode = await this.generateUniqueReferralCode(name);
      const generatedUid = uuidv4();

      // 3. Create or update user
      let user;
      if (existingUser) {
        user = await this.prisma.user.update({
          where: { id: existingUser.id },
          data: {
            name,
            isVerified: true,
            updatedAt: new Date(),
          },
          include: { wallet: true },
        });
      } else {
        user = await this.prisma.user.create({
          data: {
            uid: generatedUid,
            email,
            name,
            isVerified: true,
            wallet: { create: {} },
            referralCodes: {
              create: { code: uniqueCode },
            },
            watchlists: {
              create: { title: 'Watch Later' },
            },
          },
          include: { wallet: true },
        });
      }

      this.logger.log(`✅ [USER] Registration Successful: ${user.email} (${user.id})`);

      // 4. Device registration
      const device = await this.prisma.device.upsert({
        where: {
          userId_deviceId: {
            userId: user.id,
            deviceId: deviceInfo?.deviceId || 'unknown_device',
          },
        },
        update: {
          lastSeenAt: new Date(),
          ipAddress: ipAddress,
          userAgent: userAgent,
        },
        create: {
          userId: user.id,
          deviceId: deviceInfo?.deviceId || 'unknown_device',
          platform: deviceInfo?.platform || 'android',
          ipAddress: ipAddress,
          userAgent: userAgent,
        },
      });

      // 5. Single Device Enforcement
      await this.prisma.session.updateMany({
        where: {
          userId: user.id,
          status: 'ACTIVE',
        },
        data: { status: 'REVOKED' },
      });

      // 6. Generate Tokens
      const accessToken = this.jwtService.sign({ sub: user.id, uid: user.uid, email: user.email });
      const refreshToken = uuidv4();

      // 7. Create Session
      await this.prisma.session.create({
        data: {
          userId: user.id,
          deviceId: device.deviceId,
          accessToken,
          refreshToken,
          expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        },
      });

      // 8. Audit Log
      await this.prisma.authLog.create({
        data: {
          userId: user.id,
          event: 'REGISTER_SUCCESS',
          ipAddress: ipAddress,
          userAgent: userAgent,
          metadata: { deviceId: device.deviceId, authMethod: 'EMAIL_OTP' },
        },
      });

      // 9. Referral Processing (Single-Track Attribution with Anti-Fraud)
      if (referralCode) {
        try {
          const userCode = await this.prisma.referralCode.findUnique({
            where: { code: referralCode, isActive: true },
          });

          if (userCode && userCode.userId !== user.id) {
            const existingReferralByDevice = await this.prisma.referral.findFirst({
              where: { deviceId: deviceInfo?.deviceId, status: { not: 'REJECTED' } },
            });

            const isSuspicious = !!existingReferralByDevice;
            const suspicionReason = isSuspicious ? `Duplicate device: ${deviceInfo?.deviceId}` : null;

            await this.prisma.referral.create({
              data: {
                referrerId: userCode.userId,
                refereeId: user.id,
                codeUsed: referralCode,
                referralCodeId: userCode.id,
                status: 'PENDING',
                deviceId: deviceInfo?.deviceId,
                ipAddress: ipAddress,
                isSuspicious: isSuspicious,
                suspicionReason: suspicionReason,
              },
            });

            await this.referralService.trackEvent(user.id, 'SIGNUP');
          }
        } catch (refErr: any) {
          this.logger.warn(`[REFERRAL_WARN] Failed to process referral: ${refErr.message}`);
        }
      }

      return {
        success: true,
        accessToken,
        refreshToken,
        user: {
          id: user.id,
          uid: user.uid,
          email: user.email,
          phone: user.phone,
          name: user.name,
          balance: user.wallet?.balance || 0,
        },
      };
    }

    // Legacy Firebase registration fallback
    if (legacyFirebaseToken && rawName) {
      const decodedToken = await this.firebaseService.verifyIdToken(legacyFirebaseToken);
      const uniqueCode = await this.generateUniqueReferralCode(rawName);

      const user = await this.prisma.user.upsert({
        where: { uid: decodedToken.uid },
        update: { name: rawName, email: rawEmail || undefined, updatedAt: new Date() },
        create: {
          uid: decodedToken.uid,
          phone: decodedToken.phone_number,
          name: rawName,
          email: rawEmail || undefined,
          isVerified: true,
          wallet: { create: {} },
          referralCodes: { create: { code: uniqueCode } },
          watchlists: { create: { title: 'Watch Later' } },
        },
        include: { wallet: true },
      });

      const accessToken = this.jwtService.sign({ sub: user.id, uid: user.uid });
      const refreshToken = uuidv4();

      await this.prisma.session.create({
        data: {
          userId: user.id,
          deviceId: deviceInfo?.deviceId || 'unknown_device',
          accessToken,
          refreshToken,
          expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        },
      });

      return {
        success: true,
        accessToken,
        refreshToken,
        user: {
          id: user.id,
          uid: user.uid,
          email: user.email,
          phone: user.phone,
          name: user.name,
          balance: user.wallet?.balance || 0,
        },
      };
    }

    throw new BadRequestException('Email, verification code, and name are required');
  }

  // ---------------------------------------------------------------------------
  // PROFILE
  // ---------------------------------------------------------------------------
  @Post('profile')
  @UseGuards(JwtAuthGuard)
  async getProfile(@Req() req: any) {
    const userId = req.user.sub;

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: {
        devices: {
          orderBy: { lastSeenAt: 'desc' },
          take: 1,
        },
        wallet: {
          include: {
            transactions: {
              orderBy: { createdAt: 'desc' },
              take: 20,
            },
          },
        },
      },
    });

    if (!user) {
      throw new UnauthorizedException('User not found');
    }

    if (user.isBanned) {
      throw new UnauthorizedException(`Account suspended: ${user.banReason || 'Policy violation'}`);
    }

    const ipAddress = req.ip || req.headers['x-forwarded-for']?.toString() || 'unknown';
    this.logger.log(`Profile Fetched: ${user.email || user.phone} from ${ipAddress}`);

    // Ensure 'Watch Later' exists
    const watchLater = await this.prisma.watchlist.findFirst({
      where: { userId: user.id, title: 'Watch Later' },
    });

    if (!watchLater) {
      await this.prisma.watchlist.create({
        data: {
          userId: user.id,
          title: 'Watch Later',
          description: 'Your private collection of must-watch content.',
        },
      });
    }

    return {
      success: true,
      user,
    };
  }

  // ---------------------------------------------------------------------------
  // REFERRAL INFO (DUAL ROUTE: GET & POST)
  // ---------------------------------------------------------------------------
  @Get('referral/me')
  @UseGuards(JwtAuthGuard)
  async getMyReferral(@Req() req: any) {
    return this.resolveMyReferral(req);
  }

  @Post('referral/me')
  @UseGuards(JwtAuthGuard)
  async postMyReferral(@Req() req: any) {
    return this.resolveMyReferral(req);
  }

  private async resolveMyReferral(req: any) {
    const candidateId = req.user?.sub || req.user?.uid || req.body?.uid;
    let user = await this.prisma.user.findFirst({
      where: {
        OR: [
          { id: candidateId },
          { uid: candidateId },
        ],
      },
      include: {
        referralCodes: {
          where: { isActive: true },
          take: 1,
        },
        referralsMade: {
          include: {
            referee: { select: { name: true, phone: true, email: true } },
          },
        },
        referralReceived: true,
      },
    });

    if (!user) throw new UnauthorizedException('User not found');

    const totalEarned = user.referralsMade.reduce((sum, log) => sum + (log.referrerReward || 0), 0);
    const settings = await this.prisma.referralSettings.findFirst({
      where: { isActive: true },
    });

    return {
      success: true,
      code: user.referralCodes[0]?.code || 'N/A',
      myReferral: user.referralReceived
        ? {
            status: user.referralReceived.status,
            isSuspicious: user.referralReceived.isSuspicious,
            suspicionReason: user.referralReceived.suspicionReason,
          }
        : null,
      stats: {
        totalJoined: user.referralsMade.length,
        totalEarned: totalEarned,
      },
      settings: {
        prize: settings?.refereeReward || 0,
        referrerPrize: settings?.referrerReward || 0,
      },
      referrals: user.referralsMade,
    };
  }

  // ---------------------------------------------------------------------------
  // TOKEN REFRESH
  // ---------------------------------------------------------------------------
  @Post('refresh')
  async refreshToken(@Body('refreshToken') incomingRefreshToken: string, @Req() req: express.Request) {
    if (!incomingRefreshToken) throw new UnauthorizedException('Refresh token required');

    const ipAddress = req.ip || req.headers['x-forwarded-for']?.toString() || 'unknown';

    const session = await this.prisma.session.findUnique({
      where: { refreshToken: incomingRefreshToken },
      include: { user: { include: { wallet: true } } },
    });

    if (!session) {
      throw new UnauthorizedException('Invalid refresh token');
    }

    if (session.status === 'REVOKED') {
      this.logger.error(`Refresh token reuse detected for user ${session.userId}. Revoking all sessions.`);
      await this.prisma.session.updateMany({
        where: { userId: session.userId, status: 'ACTIVE' },
        data: { status: 'REVOKED' },
      });
      await this.prisma.authLog.create({
        data: {
          userId: session.userId,
          event: 'REFRESH_TOKEN_REUSE_ATTACK',
          ipAddress,
          metadata: { refreshToken: incomingRefreshToken.substring(0, 8) + '...' },
        },
      });
      throw new UnauthorizedException('Security violation detected. Please log in again.');
    }

    if (session.status === 'EXPIRED' || session.expiresAt < new Date()) {
      await this.prisma.session.update({
        where: { id: session.id },
        data: { status: 'EXPIRED' },
      });
      throw new UnauthorizedException('Session expired. Please log in again.');
    }

    if (session.user.isBanned) {
      throw new UnauthorizedException(`Account suspended: ${session.user.banReason || 'Policy violation'}`);
    }

    const newAccessToken = this.jwtService.sign({ sub: session.userId, uid: session.user.uid, email: session.user.email });
    const newRefreshToken = uuidv4();

    await this.prisma.$transaction([
      this.prisma.session.update({
        where: { id: session.id },
        data: { status: 'REVOKED' },
      }),
      this.prisma.session.create({
        data: {
          userId: session.userId,
          deviceId: session.deviceId,
          accessToken: newAccessToken,
          refreshToken: newRefreshToken,
          expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        },
      }),
      this.prisma.authLog.create({
        data: {
          userId: session.userId,
          event: 'TOKEN_REFRESHED',
          ipAddress,
          metadata: { deviceId: session.deviceId },
        },
      }),
    ]);

    return {
      success: true,
      accessToken: newAccessToken,
      refreshToken: newRefreshToken,
      user: {
        id: session.user.id,
        uid: session.user.uid,
        email: session.user.email,
        phone: session.user.phone,
        name: session.user.name,
        balance: session.user.wallet?.balance || 0,
      },
    };
  }

  // ---------------------------------------------------------------------------
  // LOGOUT
  // ---------------------------------------------------------------------------
  @Post('logout')
  async logout(
    @Body('refreshToken') refreshToken?: string,
    @Body('accessToken') accessTokenBody?: string,
    @Body('uid') uid?: string,
    @Body('userId') userIdBody?: string,
    @Req() req?: express.Request
  ) {
    const authHeader = req?.headers?.authorization;
    const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.substring(7) : null;
    const token = accessTokenBody || bearerToken;

    const ipAddress = req?.ip || req?.headers?.['x-forwarded-for']?.toString() || 'unknown';
    const userAgent = req?.headers?.['user-agent'] || 'mobile-app';

    let resolvedUserId: string | null = userIdBody || null;

    // 1. If we have an accessToken, verify/extract user and revoke session
    if (token) {
      try {
        const payload = await this.jwtService.verifyAsync(token).catch(() => null);
        if (payload?.sub) {
          resolvedUserId = payload.sub;
        }
      } catch (_) {}

      const session = await this.prisma.session.findFirst({
        where: { accessToken: token },
      });
      if (session) {
        resolvedUserId = session.userId;
        if (session.status === 'ACTIVE') {
          await this.prisma.session.update({
            where: { id: session.id },
            data: { status: 'REVOKED' },
          });
        }
      }
    }

    // 2. If we have a refreshToken, revoke session
    if (refreshToken) {
      const session = await this.prisma.session.findUnique({
        where: { refreshToken },
      });
      if (session) {
        resolvedUserId = session.userId;
        if (session.status === 'ACTIVE') {
          await this.prisma.session.update({
            where: { id: session.id },
            data: { status: 'REVOKED' },
          });
        }
      }
    }

    // 3. If we have a uid, resolve user
    if (!resolvedUserId && uid) {
      const user = await this.prisma.user.findFirst({
        where: { OR: [{ uid }, { id: uid }] },
        select: { id: true },
      });
      if (user) {
        resolvedUserId = user.id;
      }
    }

    // 4. Log LOGOUT_SUCCESS in AuthLog and UserMove
    if (resolvedUserId) {
      if (token || refreshToken) {
        await this.prisma.session.updateMany({
          where: {
            userId: resolvedUserId,
            status: 'ACTIVE',
            ...(token ? { accessToken: token } : {}),
            ...(refreshToken ? { refreshToken } : {}),
          },
          data: { status: 'REVOKED' },
        });
      }

      await Promise.all([
        this.prisma.authLog.create({
          data: {
            userId: resolvedUserId,
            event: 'LOGOUT_SUCCESS',
            ipAddress,
            userAgent,
            metadata: {
              timestamp: new Date().toISOString(),
              platform: req?.headers?.['sec-ch-ua-platform'] || 'mobile',
            },
          },
        }),
        (this.prisma as any).userMove.create({
          data: {
            userId: resolvedUserId,
            category: 'AUTH',
            action: 'LOGOUT_SUCCESS',
            screen: 'Profile',
            ipAddress,
            userAgent,
            metadata: { method: token ? 'token' : 'uid' },
          },
        }).catch(() => null),
      ]);
    }

    return {
      success: true,
      message: 'Session revoked and logout audit recorded successfully',
    };
  }

  private async generateUniqueReferralCode(name: string): Promise<string> {
    const settings = await this.prisma.systemSettings.findFirst();
    const prefix = settings?.referralCodePrefix || name.split(' ')[0].toUpperCase().replace(/[^A-Z]/g, '') || 'KUBER';
    const length = settings?.referralCodeLength || 6;

    let code = '';
    let exists = true;
    let attempts = 0;

    while (exists && attempts < 5) {
      const byteLen = Math.ceil(length / 2);
      const randomPart = crypto.randomBytes(byteLen).toString('hex').toUpperCase().slice(0, length);
      code = `${prefix}-${randomPart}`;

      const record = await this.prisma.referralCode.findUnique({
        where: { code },
      });

      if (!record) {
        exists = false;
      }
      attempts++;
    }
    return code;
  }

  // ---------------------------------------------------------------------------
  // ACCOUNT SELF-DELETION (STORE COMPLIANCE: APPLE & GOOGLE PLAY)
  // ---------------------------------------------------------------------------
  @Delete('account')
  @UseGuards(JwtAuthGuard)
  async deleteAccount(@Req() req: any) {
    const candidateId = req.user?.sub || req.user?.uid || req.user?.id;
    if (!candidateId) {
      throw new UnauthorizedException('Authentication required');
    }

    const user = await this.prisma.user.findFirst({
      where: {
        OR: [
          { id: candidateId },
          { uid: candidateId },
        ],
      },
    });

    if (!user) {
      throw new UnauthorizedException('User not found');
    }

    await this.prisma.$transaction(async (tx) => {
      // 1. Delete user sessions, devices, otps, auth logs
      await tx.session.deleteMany({ where: { userId: user.id } });
      await tx.device.deleteMany({ where: { userId: user.id } });
      await tx.otp.deleteMany({ where: { userId: user.id } });
      await tx.authLog.deleteMany({ where: { userId: user.id } });

      // 2. Delete watch sessions & watchlists
      await tx.watchSession.deleteMany({ where: { userId: user.id } });
      const lists = await tx.watchlist.findMany({ where: { userId: user.id } });
      for (const l of lists) {
        await tx.watchlistItem.deleteMany({ where: { watchlistId: l.id } });
      }
      await tx.watchlist.deleteMany({ where: { userId: user.id } });

      // 3. Search queries
      await tx.searchQuery.deleteMany({ where: { userId: user.id } });

      // 4. Referral data
      await tx.referralActivity.deleteMany({ where: { userId: user.id } });
      await tx.referral.deleteMany({ where: { OR: [{ referrerId: user.id }, { refereeId: user.id }] } });
      await tx.referralCode.deleteMany({ where: { userId: user.id } });

      // 5. Wallet & transactions
      await tx.rewardLog.deleteMany({ where: { userId: user.id } });
      await tx.withdrawal.deleteMany({ where: { userId: user.id } });
      await tx.transaction.deleteMany({ where: { userId: user.id } });
      await tx.wallet.deleteMany({ where: { userId: user.id } });

      // 6. Delete user record
      await tx.user.delete({ where: { id: user.id } });
    });

    this.logger.log(`[ACCOUNT_DELETED] User ${user.id} (${user.email || user.phone}) permanently deleted their account.`);

    return {
      success: true,
      message: 'Account permanently deleted successfully',
    };
  }

}
