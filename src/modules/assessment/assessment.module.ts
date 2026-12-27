import { Module } from "@nestjs/common";
import { IdentityModule } from "../identity/identity.module";
import { AssessmentService } from "./application/assessment.service";
import { AssessmentController } from "./http/assessment.controller";

@Module({
  imports: [IdentityModule],
  controllers: [AssessmentController],
  providers: [AssessmentService],
  exports: [AssessmentService],
})
export class AssessmentModule {}
