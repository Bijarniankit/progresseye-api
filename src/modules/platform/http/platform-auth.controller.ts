import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  UnauthorizedException,
} from "@nestjs/common";
import { ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import type { FastifyRequest } from "fastify";
import { AuditHandledInTransaction } from "../../../common/decorators/audit.decorator";
import { Public } from "../../../common/decorators/public.decorator";
import { ZodValidationPipe } from "../../../common/pipes/zod-validation.pipe";
import { PlatformAuthService } from "../application/platform-auth.service";
import {
  Platform2FaEnableDto,
  Platform2FaEnableResponseDto,
  Platform2FaEnableSchema,
  Platform2FaSetupResponseDto,
  Platform2FaVerifyDto,
  Platform2FaVerifyResponseDto,
  Platform2FaVerifySchema,
  PlatformFirstLoginPasswordDto,
  PlatformFirstLoginPasswordResponseDto,
  PlatformFirstLoginPasswordSchema,
  PlatformLoginDto,
  PlatformLoginResponseDto,
  PlatformLoginSchema,
} from "../dto/platform-auth.dto";

function extractBearerToken(req: FastifyRequest): string {
  const authHeader = req.headers.authorization;
  if (!authHeader) {
    throw new UnauthorizedException("Authorization header is required");
  }
  const [scheme, token] = authHeader.split(" ");
  if (scheme?.toLowerCase() !== "bearer" || !token) {
    throw new UnauthorizedException("Invalid authorization scheme. Bearer token required.");
  }
  return token;
}

@ApiTags("Platform Auth")
@AuditHandledInTransaction("Platform auth events audited by PlatformAuditService")
@Controller("platform/auth")
export class PlatformAuthController {
  constructor(private readonly platformAuthService: PlatformAuthService) {}

  @Post("login")
  @Public(
    "Global platform admin authentication; verifies credentials and issues 2FA challenge token",
  )
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Platform administrator login (2FA mandatory)",
    description:
      "Verifies credentials and never issues an access token directly. Returns a 15-minute (900s) platform_pwd_change_pending token when mustChangePassword is true, or a 5-minute (300s) platform_2fa_pending / platform_2fa_setup_pending token otherwise.",
  })
  @ApiResponse({
    status: 200,
    description:
      "Challenge token issued (15-minute platform_pwd_change_pending or 5-minute 2FA setup/verify token)",
    type: PlatformLoginResponseDto,
  })
  @ApiResponse({ status: 401, description: "Invalid platform credentials" })
  async login(
    @Body(new ZodValidationPipe(PlatformLoginSchema)) dto: PlatformLoginDto,
    @Req() req: FastifyRequest,
  ) {
    const clientIp = req.ip || "127.0.0.1";
    const userAgent = req.headers["user-agent"];
    return this.platformAuthService.login(dto, { ip: clientIp, userAgent });
  }

  @Post("first-login-password")
  @Public(
    "Platform first-login forced password change; requires temporary platform_pwd_change_pending scope token",
  )
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Change initial password and proceed to mandatory platform 2FA step",
    description:
      "Consumes a 15-minute platform_pwd_change_pending token, enforces password policy/strength/breach rules, clears mustChangePassword, revokes prior sessions, and returns a 5-minute (300s) platform_2fa_setup_pending or platform_2fa_pending token.",
  })
  @ApiResponse({
    status: 200,
    description: "Password updated; returns 5-minute (300s) 2FA challenge or setup token",
    type: PlatformFirstLoginPasswordResponseDto,
  })
  @ApiResponse({ status: 400, description: "Password fails policy, strength, or breach check" })
  @ApiResponse({ status: 401, description: "Unauthorized or invalid temporary token" })
  async firstLoginPassword(
    @Body(new ZodValidationPipe(PlatformFirstLoginPasswordSchema))
    dto: PlatformFirstLoginPasswordDto,
    @Req() req: FastifyRequest,
  ) {
    const token = extractBearerToken(req);
    const clientIp = req.ip || "127.0.0.1";
    const userAgent = req.headers["user-agent"];
    return this.platformAuthService.firstLoginPassword(token, dto, { ip: clientIp, userAgent });
  }

  @Post("2fa/setup")
  @Public(
    "Platform 2FA secret generation; requires temporary platform_2fa_setup_pending scope token",
  )
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Initialize 2FA setup for platform admin",
    description:
      "Requires a 5-minute (300s) platform_2fa_setup_pending temporary token and returns the TOTP secret and otpauth provisioning URI.",
  })
  @ApiResponse({
    status: 200,
    description: "TOTP secret and provisioning URI",
    type: Platform2FaSetupResponseDto,
  })
  @ApiResponse({ status: 401, description: "Unauthorized or invalid temporary token" })
  async setup2Fa(@Req() req: FastifyRequest) {
    const token = extractBearerToken(req);
    return this.platformAuthService.setup2Fa(token);
  }

  @Post("2fa/enable")
  @Public(
    "Platform 2FA enrollment completion; requires temporary platform_2fa_setup_pending scope token",
  )
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Verify first code to activate platform 2FA and receive recovery codes",
    description:
      "Consumes a 5-minute (300s) platform_2fa_setup_pending token, activates TOTP, returns one-time recovery codes, and issues a 15-minute (900s) platform access token.",
  })
  @ApiResponse({
    status: 200,
    description: "2FA activated and 15-minute (900s) platform access token issued",
    type: Platform2FaEnableResponseDto,
  })
  @ApiResponse({ status: 400, description: "Invalid code or setup not initiated" })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  async enable2Fa(
    @Body(new ZodValidationPipe(Platform2FaEnableSchema)) dto: Platform2FaEnableDto,
    @Req() req: FastifyRequest,
  ) {
    const token = extractBearerToken(req);
    const clientIp = req.ip || "127.0.0.1";
    const userAgent = req.headers["user-agent"];
    return this.platformAuthService.enable2Fa(token, dto, { ip: clientIp, userAgent });
  }

  @Post("2fa/verify")
  @Public("Platform 2FA challenge completion; requires temporary platform_2fa_pending scope token")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Complete platform login with 6-digit TOTP code or recovery code",
    description:
      "Consumes a 5-minute (300s) platform_2fa_pending token and issues a 15-minute (900s) platform access token (in-memory session; no refresh cookie).",
  })
  @ApiResponse({
    status: 200,
    description: "Login successful; returns 15-minute (900s) platform access token",
    type: Platform2FaVerifyResponseDto,
  })
  @ApiResponse({ status: 401, description: "Invalid two-factor code or credentials" })
  async verify2Fa(
    @Body(new ZodValidationPipe(Platform2FaVerifySchema)) dto: Platform2FaVerifyDto,
    @Req() req: FastifyRequest,
  ) {
    const token = extractBearerToken(req);
    const clientIp = req.ip || "127.0.0.1";
    const userAgent = req.headers["user-agent"];
    return this.platformAuthService.verify2Fa(token, dto, { ip: clientIp, userAgent });
  }
}
