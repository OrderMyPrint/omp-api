import { Global, Module } from "@nestjs/common";
import { ContactController } from "./contact.controller";
import { EmailService } from "./email.service";

/** Transactional email (D-07), available to every module. */
@Global()
@Module({
  controllers: [ContactController],
  providers: [EmailService],
  exports: [EmailService],
})
export class EmailModule {}
