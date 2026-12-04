import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { ErrorCode } from "./error-codes.enum";

export class ProblemInvalidParamDto {
  @ApiProperty({ example: "email" })
  name!: string;

  @ApiProperty({ example: "Invalid email address" })
  reason!: string;
}

export class ProblemDetailsDto {
  @ApiProperty({ example: "/errors/TWO_FACTOR_REQUIRED" })
  type!: string;

  @ApiProperty({ example: "Forbidden" })
  title!: string;

  @ApiProperty({ example: 403 })
  status!: number;

  @ApiProperty({ example: "Two-factor authentication enrollment is mandatory." })
  detail!: string;

  @ApiPropertyOptional({ example: "/api/v1/identity/roles" })
  instance?: string;

  @ApiProperty({ enum: ErrorCode, enumName: "ErrorCode" })
  code!: ErrorCode;

  @ApiProperty({ example: "2026-12-04T10:00:00.000Z" })
  timestamp!: string;

  @ApiPropertyOptional({ example: "req-123" })
  traceId?: string;

  @ApiPropertyOptional({ type: [ProblemInvalidParamDto] })
  invalidParams?: ProblemInvalidParamDto[];

  @ApiPropertyOptional({
    type: [String],
    example: ["identity.role.delete"],
    description:
      "Permission codes from the actor's own submission that the actor does not hold (on PRIVILEGE_ESCALATION_PREVENTED).",
  })
  blockedPermissions?: string[];
}
