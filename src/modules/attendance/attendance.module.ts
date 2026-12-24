import { Module } from "@nestjs/common";
import { IdentityModule } from "../identity/identity.module";
import { AttendanceService } from "./application/attendance.service";
import {
  AttendanceController,
  AttendanceDevicePunchController,
} from "./http/attendance.controller";

@Module({
  imports: [IdentityModule],
  controllers: [AttendanceController, AttendanceDevicePunchController],
  providers: [AttendanceService],
  exports: [AttendanceService],
})
export class AttendanceModule {}
