import { Module } from "@nestjs/common";
import { IdentityModule } from "../identity/identity.module";
import { TimetableService } from "./application/timetable.service";
import { TimetableController } from "./http/timetable.controller";

@Module({
  imports: [IdentityModule],
  controllers: [TimetableController],
  providers: [TimetableService],
  exports: [TimetableService],
})
export class TimetableModule {}
