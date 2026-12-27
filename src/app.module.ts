import { Module } from "@nestjs/common";
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from "@nestjs/core";
import { ThrottlerGuard, ThrottlerModule } from "@nestjs/throttler";
import { LoggerModule } from "nestjs-pino";
import { AuditModule } from "./common/audit/audit.module";
import { ProblemExceptionFilter } from "./common/filters/problem-exception.filter";
import { AuditInterceptor } from "./common/interceptors/audit.interceptor";
import { TenantContextModule } from "./common/request-context/tenant-context.module";
import { ConfigModule } from "./config/config.module";
import { AppConfigService } from "./config/config.service";
import { PrismaModule } from "./infra/prisma/prisma.module";
import { RedisModule } from "./infra/redis/redis.module";
import { ThrottlerStorageRedisService } from "./infra/redis/throttler-storage-redis.service";
import { AcademicModule } from "./modules/academic/academic.module";
import { AssessmentModule } from "./modules/assessment/assessment.module";
import { AttendanceModule } from "./modules/attendance/attendance.module";
import { IdentityModule } from "./modules/identity/identity.module";
import { ImportsModule } from "./modules/imports/imports.module";
import { PeopleModule } from "./modules/people/people.module";
import { DiagnosticModule } from "./modules/platform/diagnostic/diagnostic.module";
import { HealthModule } from "./modules/platform/health/health.module";
import { PlatformModule } from "./modules/platform/platform.module";
import { PublicModule } from "./modules/public/public.module";
import { TimetableModule } from "./modules/timetable/timetable.module";

@Module({
  imports: [
    ConfigModule,
    TenantContextModule,
    LoggerModule.forRootAsync({
      imports: [ConfigModule],
      inject: [AppConfigService],
      useFactory: (config: AppConfigService) => ({
        pinoHttp: {
          stream: (
            globalThis as unknown as { __PINO_TEST_STREAM__?: import("node:stream").Writable }
          ).__PINO_TEST_STREAM__,
          level: config.get("LOG_LEVEL"),
          transport: config.isDevelopment
            ? {
                target: "pino-pretty",
                options: {
                  colorize: true,
                  singleLine: true,
                  translateTime: "SYS:standard",
                },
              }
            : undefined,
          autoLogging: {
            ignore: (req) => (req.url ? req.url.includes("/health/live") : false),
          },
          genReqId: (req) =>
            (req.headers["x-request-id"] as string | undefined) ?? crypto.randomUUID(),
          redact: [
            "req.headers.authorization",
            "req.headers.cookie",
            'req.headers["x-forwarded-for"]',
            'req.headers["x-real-ip"]',
            'req.headers["cf-connecting-ip"]',
            "req.remoteAddress",
            "body.password",
            "body.currentPassword",
            "body.newPassword",
            "body.token",
            "body.refreshToken",
            "body.otp",
            "body.code",
            "body.recoveryCode",
            "body.twoFactorSecret",
            "body.secret",
            "body.apiKey",
            "body.email",
            "body.name",
            "body.schoolName",
            "body.message",
            "body.notes",
            "body.turnstileToken",
            "body.website_url",
            "body.topic",
            "body.firstName",
            "body.lastName",
            "body.dateOfBirth",
            "body.phone",
            "body.address",
            "body.submittedDateOfBirth",
            "body.admissionNumber",
            "res.body.signedUrl",
            "req.query.q",
            "req.query.search",
          ],
        },
      }),
    }),
    ThrottlerModule.forRootAsync({
      imports: [ConfigModule, RedisModule],
      inject: [AppConfigService, ThrottlerStorageRedisService],
      useFactory: (config: AppConfigService, storage: ThrottlerStorageRedisService) => ({
        throttlers: [
          {
            name: "default",
            ttl: config.get("THROTTLE_TTL"),
            limit: config.get("THROTTLE_LIMIT"),
          },
        ],
        storage,
      }),
    }),
    PrismaModule,
    RedisModule,
    AuditModule,
    HealthModule,
    DiagnosticModule,
    PublicModule,
    IdentityModule,
    AcademicModule,
    PeopleModule,
    TimetableModule,
    AttendanceModule,
    AssessmentModule,
    ImportsModule,
    PlatformModule,
  ],
  controllers: [],
  providers: [
    {
      provide: APP_FILTER,
      useClass: ProblemExceptionFilter,
    },
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
    {
      provide: APP_INTERCEPTOR,
      useClass: AuditInterceptor,
    },
  ],
})
export class AppModule {}
