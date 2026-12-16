"""Synthetic-only helpers for process and event-stream regression tests."""
import io
import json

from pypdf import PdfWriter


def pdf_bytes(password=None):
    writer = PdfWriter()
    writer.add_blank_page(width=612, height=792)
    if password:
        writer.encrypt(password)
    with io.BytesIO() as output:
        writer.write(output)
        return output.getvalue()


def decode_events(response):
    events = []
    for chunk in response.text.strip().replace("\r\n", "\n").split("\n\n"):
        fields = dict(line.split(": ", 1) for line in chunk.splitlines() if ": " in line)
        if "id" in fields:
            events.append((int(fields["id"]), fields["event"], json.loads(fields["data"])))
    return events
