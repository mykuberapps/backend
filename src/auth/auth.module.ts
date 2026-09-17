import { Module, Global } from '@nestjs/common';
import { AuthController } from './auth.controller';
import { FirebaseService } from '../firebase/firebase.service';
import { JwtModule } from '@nestjs/jwt';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma.service';
import { ReferralService } from '../admin/referral.service';
import { MailModule } from '../mail/mail.module';

@Global()
@Module({
  imports: [
    MailModule,
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        global: true,
        secret: config.get<string>('JWT_SECRET'),
        signOptions: {
          expiresIn: (config.get<string>('JWT_EXPIRES_IN') || '7d') as any,
        },
      }),
    }),
  ],
  controllers: [AuthController],
  providers: [FirebaseService, PrismaService, ReferralService],
  exports: [JwtModule],
})
export class AuthModule {}
