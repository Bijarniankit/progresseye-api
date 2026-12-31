import { Injectable, ServiceUnavailableException } from "@nestjs/common";
import { ErrorCode } from "../../../common/errors/error-codes.enum";
import { AppConfigService } from "../../../config/config.service";

@Injectable()
export class GotenbergService {
  constructor(private readonly configService: AppConfigService) {}

  async renderHtmlToPdf(html: string): Promise<Buffer> {
    const baseUrl = this.configService.get("GOTENBERG_URL").replace(/\/+$/, "");
    const form = new FormData();
    form.append("files", new Blob([html], { type: "text/html; charset=utf-8" }), "index.html");
    form.append("paperWidth", "8.27");
    form.append("paperHeight", "11.69");
    form.append("marginTop", "0.45");
    form.append("marginBottom", "0.45");
    form.append("marginLeft", "0.45");
    form.append("marginRight", "0.45");
    form.append("printBackground", "true");

    let res: Response;
    try {
      res = await fetch(`${baseUrl}/forms/chromium/convert/html`, {
        method: "POST",
        body: form,
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      throw new ServiceUnavailableException({
        code: ErrorCode.SERVICE_UNAVAILABLE,
        message: `PDF service unavailable: ${err instanceof Error ? err.message : "unknown error"}`,
      });
    }

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new ServiceUnavailableException({
        code: ErrorCode.SERVICE_UNAVAILABLE,
        message: `PDF generation failed (${res.status}): ${text.slice(0, 200)}`,
      });
    }

    const bytes = await res.arrayBuffer();
    return Buffer.from(bytes);
  }
}
