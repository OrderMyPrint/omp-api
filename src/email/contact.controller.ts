import { Body, Controller, HttpCode, Post } from "@nestjs/common";
import { ApiOperation, ApiTags } from "@nestjs/swagger";
import { Throttle } from "@nestjs/throttler";
import { z } from "zod";
import { ProblemException } from "../common/problem";
import { EmailService } from "./email.service";
import { CONTACT_TOPICS, type ContactTopic, contactAlert, contactReceived } from "./templates";

const contactSchema = z
  .object({
    name: z.string().trim().min(2).max(80),
    phone: z
      .string()
      .trim()
      .regex(/^(\+91)?[6-9]\d{9}$/, "Enter a 10-digit Indian mobile number"),
    email: z.string().trim().email().max(120).optional().or(z.literal("")),
    topic: z.enum(Object.keys(CONTACT_TOPICS) as [ContactTopic, ...ContactTopic[]]),
    message: z.string().trim().min(10).max(2000),
    /** Hidden field people never fill in; bots often do. */
    website: z.string().max(200).optional(),
  })
  .strict();

/** Storefront contact form (SF-HELP-02): emails the support inbox and thanks the customer. */
@ApiTags("contact")
@Controller("contact")
export class ContactController {
  constructor(private readonly email: EmailService) {}

  @Post()
  @HttpCode(202)
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  @ApiOperation({ summary: "Send a message to the support team" })
  async send(@Body() body: unknown) {
    const input = contactSchema.parse(body);
    if (input.website) return { received: true }; // quietly drop bot submissions
    const phone = input.phone.startsWith("+91") ? input.phone : `+91${input.phone}`;
    const customerEmail = input.email || null;
    const inbox = await this.email.inbox("support");
    // Messages aren't stored: if the support inbox can't be emailed, say so rather than lose the message.
    const delivered =
      inbox &&
      (await this.email.send({
        ...contactAlert({ name: input.name, phone, email: customerEmail, topic: input.topic, message: input.message }),
        from: "noreply",
        to: inbox,
        ...(customerEmail ? { replyTo: customerEmail } : {}),
      }));
    if (!delivered)
      throw new ProblemException(
        503,
        "MESSAGING_UNAVAILABLE",
        "Messages can't be sent right now",
        "Please call or WhatsApp us instead, or try again later.",
      );
    if (customerEmail)
      await this.email.send({
        ...contactReceived({ name: input.name, topic: input.topic, message: input.message }),
        from: "support",
        to: customerEmail,
      });
    return { received: true };
  }
}
