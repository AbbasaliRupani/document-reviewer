import { PDFParse } from "pdf-parse";

export async function parsePdf(
    pdf: Buffer
): Promise<string> {

    const parser = new PDFParse({
        data: new Uint8Array(pdf)
    });

    try {
        const result = await parser.getText();

        const text = result.text
            .replace(/[ \t]+/g, " ")
            .replace(/^ +| +$/gm, "")
            .trim();

        if (!text) {
            throw new Error(
                "No extractable text; OCR is not supported"
            );
        }

        if (Buffer.byteLength(text, "utf8") > 120000) {
            throw new Error("PDF text exceeds limit");
        }

        return text;

    } finally {
        await parser.destroy();
    }
}