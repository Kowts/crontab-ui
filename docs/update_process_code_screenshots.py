from pathlib import Path

from PIL import Image, ImageDraw, ImageFont


DOCS_DIR = Path(__file__).resolve().parent
IMAGES_DIR = DOCS_DIR / "images"


def font(size, bold=False):
    candidates = [
        r"C:\Windows\Fonts\segoeuib.ttf" if bold else r"C:\Windows\Fonts\segoeui.ttf",
        r"C:\Windows\Fonts\arialbd.ttf" if bold else r"C:\Windows\Fonts\arial.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf" if bold
        else "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    ]
    path = next((candidate for candidate in candidates if Path(candidate).exists()), None)
    return ImageFont.truetype(path, size) if path else ImageFont.load_default()


def draw_code(draw, xy, code, font_size=11):
    text = f"[{code}]"
    fnt = font(font_size, bold=True)
    bounds = draw.textbbox((0, 0), text, font=fnt)
    width = bounds[2] - bounds[0] + 12
    height = bounds[3] - bounds[1] + 6
    x, y = xy
    draw.rounded_rectangle((x, y, x + width, y + height), radius=5,
                           fill="#10243d", outline="#315b86")
    draw.text((x + 6, y + 2), text, fill="#6da8ff", font=fnt)


def update_task_list():
    path = IMAGES_DIR / "task-list-dark.png"
    image = Image.open(path).convert("RGB")
    draw = ImageDraw.Draw(image)
    codes = [
        ("JOB-CLEAN-001", 196),
        ("OPS-DB-002", 236),
        ("MON-HEALTH-003", 276),
        ("ETL-PARTNER-004", 316),
        ("OPS-LOG-005", 356),
        ("REP-WEEKLY-006", 396),
        ("ETL-INVOICE-007", 436),
    ]
    for code, y in codes:
        draw_code(draw, (220, y), code, 9)
    image.save(path, "PNG")


def update_create_task():
    path = IMAGES_DIR / "new-task-dark.png"
    image = Image.open(path).convert("RGB")
    draw = ImageDraw.Draw(image)

    # Split the former status area into required process_code and status fields.
    draw.rounded_rectangle((1004, 146, 1768, 224), radius=8, fill="#182438")
    draw.text((1018, 155), "Código do processo", fill="#aab8cd", font=font(15, bold=True))
    draw.rounded_rectangle((1018, 178, 1405, 218), radius=5, fill="#111d30",
                           outline="#34445c")
    draw.text((1032, 187), "ETL-DSI-063", fill="#e8eef8", font=font(16, bold=True))
    draw.text((1420, 155), "Estado", fill="#aab8cd", font=font(15, bold=True))
    draw.rounded_rectangle((1420, 178, 1754, 218), radius=5, fill="#111d30",
                           outline="#34445c")
    draw.ellipse((1434, 190, 1445, 201), fill="#57d6ad")
    draw.text((1453, 187), "Activa", fill="#e8eef8", font=font(16, bold=True))
    draw.text((1018, 228), "Obrigatório. Identificador usado pela Automation Hub.",
              fill="#91a2ba", font=font(12))
    image.save(path, "PNG")


def update_execution_panel():
    path = IMAGES_DIR / "execution-panel-dark.png"
    image = Image.open(path).convert("RGB")
    draw = ImageDraw.Draw(image)
    draw_code(draw, (590, 168), "ETL-DSI-063", 12)
    image.save(path, "PNG")


def main():
    update_task_list()
    update_create_task()
    update_execution_panel()


if __name__ == "__main__":
    main()
