import { Module } from "@nestjs/common";
import { S3StorageService } from "../../infra/storage/s3-storage.service";
import { IdentityModule } from "../identity/identity.module";
import { AssessmentService } from "./application/assessment.service";
import { AssessmentController } from "./http/assessment.controller";
import { GotenbergService } from "./infra/gotenberg.service";
import { ReportCardQueueService } from "./infra/report-card-worker.processor";

@Module({
  imports: [IdentityModule],
  controllers: [AssessmentController],
  providers: [AssessmentService, S3StorageService, GotenbergService, ReportCardQueueService],
  exports: [AssessmentService],
})
export class AssessmentModule {}
