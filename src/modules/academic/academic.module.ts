import { Module } from "@nestjs/common";
import { IdentityModule } from "../identity/identity.module";
import { AcademicService } from "./application/academic.service";
import { AcademicController } from "./http/academic.controller";

@Module({
  imports: [IdentityModule],
  controllers: [AcademicController],
  providers: [AcademicService],
  exports: [AcademicService],
})
export class AcademicModule {}
