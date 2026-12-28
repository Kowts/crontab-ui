from pathlib import Path

from docx import Document
from docx.enum.section import WD_SECTION
from docx.enum.table import WD_ALIGN_VERTICAL, WD_TABLE_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Cm, Pt, RGBColor
from PIL import Image, ImageDraw, ImageFont


DOCS_DIR = Path(__file__).resolve().parent
OUTPUT = DOCS_DIR / "Documentacao_Aplicacao_Web_CrontabUI.docx"

NAVY = "1F3864"
BLUE = "2E74B5"
GREEN = "21BA45"
ORANGE = "F2711C"
RED = "DB2828"
GREY = "595959"
DARK_GREY = "404040"
ZEBRA = "EEF3FA"
BORDER = "BFBFBF"
CODE_BG = "F2F2F2"


def set_cell_shading(cell, fill):
    tc_pr = cell._tc.get_or_add_tcPr()
    shd = tc_pr.find(qn("w:shd"))
    if shd is None:
        shd = OxmlElement("w:shd")
        tc_pr.append(shd)
    shd.set(qn("w:fill"), fill)


def set_cell_margins(cell, top=80, start=100, bottom=80, end=100):
    tc_pr = cell._tc.get_or_add_tcPr()
    tc_mar = tc_pr.first_child_found_in("w:tcMar")
    if tc_mar is None:
        tc_mar = OxmlElement("w:tcMar")
        tc_pr.append(tc_mar)
    for margin, value in (("top", top), ("start", start), ("bottom", bottom), ("end", end)):
        node = tc_mar.find(qn(f"w:{margin}"))
        if node is None:
            node = OxmlElement(f"w:{margin}")
            tc_mar.append(node)
        node.set(qn("w:w"), str(value))
        node.set(qn("w:type"), "dxa")


def set_repeat_table_header(row):
    tr_pr = row._tr.get_or_add_trPr()
    header = OxmlElement("w:tblHeader")
    header.set(qn("w:val"), "true")
    tr_pr.append(header)


def add_field(paragraph, field):
    run = paragraph.add_run()
    begin = OxmlElement("w:fldChar")
    begin.set(qn("w:fldCharType"), "begin")
    instr = OxmlElement("w:instrText")
    instr.set(qn("xml:space"), "preserve")
    instr.text = field
    end = OxmlElement("w:fldChar")
    end.set(qn("w:fldCharType"), "end")
    run._r.append(begin)
    run._r.append(instr)
    run._r.append(end)


doc = Document()
section = doc.sections[0]
section.page_width = Cm(21)
section.page_height = Cm(29.7)
section.top_margin = Cm(1.5)
section.bottom_margin = Cm(1.5)
section.left_margin = Cm(1.5)
section.right_margin = Cm(1.5)
section.different_first_page_header_footer = True

styles = doc.styles
styles["Normal"].font.name = "Calibri"
styles["Normal"].font.size = Pt(11)
styles["Normal"].font.color.rgb = RGBColor.from_string("222222")
styles["Normal"].paragraph_format.space_after = Pt(6)
styles["Normal"].paragraph_format.line_spacing = 1.15

for name, size, color in (
    ("Title", 28, NAVY),
    ("Heading 1", 18, NAVY),
    ("Heading 2", 14, BLUE),
    ("Heading 3", 12, DARK_GREY),
):
    style = styles[name]
    style.font.name = "Calibri"
    style.font.size = Pt(size)
    style.font.bold = True
    style.font.color.rgb = RGBColor.from_string(color)

styles["Heading 1"].paragraph_format.space_before = Pt(12)
styles["Heading 1"].paragraph_format.space_after = Pt(8)
styles["Heading 1"].paragraph_format.keep_with_next = True
styles["Heading 2"].paragraph_format.space_before = Pt(10)
styles["Heading 2"].paragraph_format.space_after = Pt(6)
styles["Heading 2"].paragraph_format.keep_with_next = True


def heading(text, level=1):
    p = doc.add_heading(text, level=level)
    p.paragraph_format.keep_with_next = True
    return p


def paragraph(text="", bold_prefix=None, italic=False):
    p = doc.add_paragraph()
    p.paragraph_format.space_after = Pt(6)
    if bold_prefix and text.startswith(bold_prefix):
        p.add_run(bold_prefix).bold = True
        p.add_run(text[len(bold_prefix):])
    else:
        r = p.add_run(text)
        r.italic = italic
    return p


def bullet(text):
    p = doc.add_paragraph(style="List Bullet")
    p.paragraph_format.space_after = Pt(3)
    p.add_run(text)
    return p


def numbered(text):
    p = doc.add_paragraph(style="List Number")
    p.paragraph_format.space_after = Pt(3)
    p.add_run(text)
    return p


def table(headers, rows, widths=None):
    tbl = doc.add_table(rows=1, cols=len(headers))
    tbl.alignment = WD_TABLE_ALIGNMENT.CENTER
    tbl.style = "Table Grid"
    tbl.autofit = True
    set_repeat_table_header(tbl.rows[0])
    for i, header in enumerate(headers):
        cell = tbl.rows[0].cells[i]
        set_cell_shading(cell, NAVY)
        set_cell_margins(cell)
        cell.vertical_alignment = WD_ALIGN_VERTICAL.CENTER
        p = cell.paragraphs[0]
        r = p.add_run(str(header))
        r.bold = True
        r.font.name = "Calibri"
        r.font.size = Pt(9)
        r.font.color.rgb = RGBColor(255, 255, 255)
    for ri, row in enumerate(rows):
        cells = tbl.add_row().cells
        for ci, value in enumerate(row):
            cell = cells[ci]
            if ri % 2:
                set_cell_shading(cell, ZEBRA)
            set_cell_margins(cell)
            cell.vertical_alignment = WD_ALIGN_VERTICAL.TOP
            p = cell.paragraphs[0]
            r = p.add_run(str(value))
            r.font.name = "Calibri"
            r.font.size = Pt(9)
            r.font.color.rgb = RGBColor.from_string("222222")
    if widths:
        for row in tbl.rows:
            for cell, width in zip(row.cells, widths):
                cell.width = width
    doc.add_paragraph().paragraph_format.space_after = Pt(2)
    return tbl


def callout(title, text, fill="FFF6E9", bar=ORANGE):
    tbl = doc.add_table(rows=1, cols=1)
    tbl.alignment = WD_TABLE_ALIGNMENT.CENTER
    tbl.style = "Table Grid"
    cell = tbl.cell(0, 0)
    set_cell_shading(cell, fill)
    set_cell_margins(cell, top=110, start=180, bottom=110, end=150)
    p = cell.paragraphs[0]
    r = p.add_run(title)
    r.bold = True
    r.font.color.rgb = RGBColor.from_string(bar)
    p = cell.add_paragraph(text)
    p.paragraph_format.space_after = Pt(0)
    doc.add_paragraph().paragraph_format.space_after = Pt(2)


def add_picture(name, caption, width=15.5):
    path = DOCS_DIR / "images" / name
    if not path.exists():
        return
    p = doc.add_paragraph()
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    p.paragraph_format.keep_with_next = True
    p.add_run().add_picture(str(path), width=Cm(width))
    c = doc.add_paragraph(caption)
    c.alignment = WD_ALIGN_PARAGRAPH.CENTER
    c.runs[0].italic = True
    c.runs[0].font.size = Pt(9)
    c.runs[0].font.color.rgb = RGBColor.from_string(GREY)


FLOW_DIR = DOCS_DIR / "images" / "flows"


def flow_fonts():
    candidates = [
        r"C:\Windows\Fonts\segoeui.ttf",
        r"C:\Windows\Fonts\arial.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    ]
    font_path = next((path for path in candidates if Path(path).exists()), None)
    if font_path:
        return {
            "title": ImageFont.truetype(font_path, 30),
            "node": ImageFont.truetype(font_path, 21),
            "small": ImageFont.truetype(font_path, 17),
        }
    return {
        "title": ImageFont.load_default(),
        "node": ImageFont.load_default(),
        "small": ImageFont.load_default(),
    }


def draw_flow_title(draw, title, size, font):
    bounds = draw.textbbox((0, 0), title, font=font)
    draw.text(((size[0] - (bounds[2] - bounds[0])) / 2, 24), title, fill="#1F3864", font=font)


def wrap_flow_text(draw, text, font, max_width):
    words = text.split()
    lines = []
    current = ""
    for word in words:
        candidate = word if not current else f"{current} {word}"
        bounds = draw.textbbox((0, 0), candidate, font=font)
        if bounds[2] - bounds[0] <= max_width:
            current = candidate
        else:
            if current:
                lines.append(current)
            current = word
    if current:
        lines.append(current)
    return lines


def flow_node(draw, box, title, detail="", fill="#FFFFFF", border="#2E74B5", title_color="#1F3864",
              detail_color="#595959", font_map=None):
    font_map = font_map or flow_fonts()
    x1, y1, x2, y2 = box
    draw.rounded_rectangle(box, radius=18, fill=fill, outline=border, width=3)
    title_lines = wrap_flow_text(draw, title, font_map["node"], x2 - x1 - 32)
    detail_lines = wrap_flow_text(draw, detail, font_map["small"], x2 - x1 - 32) if detail else []
    all_lines = title_lines + detail_lines
    line_height = 29
    total_height = len(all_lines) * line_height
    top = y1 + max(12, ((y2 - y1) - total_height) / 2)
    y = top
    for index, line in enumerate(title_lines):
        bounds = draw.textbbox((0, 0), line, font=font_map["node"])
        draw.text(((x1 + x2 - (bounds[2] - bounds[0])) / 2, y), line,
                  fill=title_color, font=font_map["node"])
        y += line_height
    for line in detail_lines:
        bounds = draw.textbbox((0, 0), line, font=font_map["small"])
        draw.text(((x1 + x2 - (bounds[2] - bounds[0])) / 2, y), line,
                  fill=detail_color, font=font_map["small"])
        y += line_height


def flow_arrow(draw, start, end=None, color="#5A6A83", label=None, font_map=None, dashed=False):
    if end is None:
        x1, y1, x2, y2 = start
        start = (x1, y1)
        end = (x2, y2)
    font_map = font_map or flow_fonts()
    x1, y1 = start
    x2, y2 = end
    if dashed:
        for index in range(0, 12):
            pass
    draw.line((x1, y1, x2, y2), fill=color, width=4)
    angle = 0.0
    import math
    angle = math.atan2(y2 - y1, x2 - x1)
    size = 12
    points = [
        (x2, y2),
        (x2 - size * math.cos(angle - math.pi / 6), y2 - size * math.sin(angle - math.pi / 6)),
        (x2 - size * math.cos(angle + math.pi / 6), y2 - size * math.sin(angle + math.pi / 6)),
    ]
    draw.polygon(points, fill=color)
    if label:
        bounds = draw.textbbox((0, 0), label, font=font_map["small"])
        draw.rounded_rectangle(
            (min(x1, x2) + (abs(x2 - x1) - (bounds[2] - bounds[0])) / 2 - 8,
             min(y1, y2) + (abs(y2 - y1) - (bounds[3] - bounds[1])) / 2 - 5,
             min(x1, x2) + (abs(x2 - x1) + (bounds[2] - bounds[0])) / 2 + 8,
             min(y1, y2) + (abs(y2 - y1) + (bounds[3] - bounds[1])) / 2 + 5),
            radius=8,
            fill="#FFFFFF",
            outline="#D8E2EF",
            width=1,
        )
        draw.text(
            (min(x1, x2) + (abs(x2 - x1) - (bounds[2] - bounds[0])) / 2,
             min(y1, y2) + (abs(y2 - y1) - (bounds[3] - bounds[1])) / 2),
            label,
            fill=color,
            font=font_map["small"],
        )


def save_flow_image(name, width, height, draw_callback):
    FLOW_DIR.mkdir(parents=True, exist_ok=True)
    image = Image.new("RGB", (width, height), "#F7F9FC")
    draw = ImageDraw.Draw(image)
    draw_callback(draw, flow_fonts())
    path = FLOW_DIR / name
    image.save(path, "PNG")
    return path


def create_flow_images():
    def architecture(draw, fonts):
        size = (1600, 720)
        draw_flow_title(draw, "Arquitectura lógica e fluxos de dados", size, fonts["title"])
        flow_node(draw, (55, 155, 260, 285), "Browser", "EJS / Bootstrap / JS", "#FFFFFF", "#2E74B5", font_map=fonts)
        flow_node(draw, (340, 155, 545, 285), "Express", "Autenticação / RBAC / CSRF", "#EDF4FC", "#2E74B5", font_map=fonts)
        flow_node(draw, (625, 155, 830, 285), "crontab.js", "Validação / publicação / execução", "#FFFFFF", "#2E74B5", font_map=fonts)
        flow_node(draw, (910, 155, 1115, 285), "SQLite", "Tarefas / execuções / utilizadores", "#EDF4FC", "#21BA45", font_map=fonts)
        flow_node(draw, (1195, 155, 1405, 285), "Scheduler", "Supercronic / crontab", "#FFFFFF", "#5A6A83", font_map=fonts)
        flow_arrow(draw, (260, 220, 340, 220), font_map=fonts)
        flow_arrow(draw, (545, 220, 625, 220), font_map=fonts)
        flow_arrow(draw, (830, 220, 910, 220), font_map=fonts)
        flow_arrow(draw, (830, 255, 1195, 255), font_map=fonts)
        flow_node(draw, (625, 390, 830, 520), "Executores", "legacy / argv / cgroups / agente", "#FFF6E9", "#F2711C", font_map=fonts)
        flow_node(draw, (910, 390, 1115, 520), "Logs e auditoria", "Output / JSONL / operation ID", "#FFFFFF", "#595959", font_map=fonts)
        flow_node(draw, (1195, 390, 1405, 520), "Mailer", "Perfis SMTP / alertas", "#FDECEC", "#DB2828", font_map=fonts)
        flow_arrow(draw, (727, 285, 727, 390), font_map=fonts)
        flow_arrow(draw, (830, 455, 910, 455), font_map=fonts)
        flow_arrow(draw, (1115, 455, 1195, 455), font_map=fonts)

    save_flow_image("01_arq_arquitectura.png", 1600, 720, architecture)

    def publication(draw, fonts):
        size = (1600, 720)
        draw_flow_title(draw, "Fluxo de criação, publicação e confirmação", size, fonts["title"])
        flow_node(draw, (45, 210, 250, 340), "1. Guardar", "Alteração local na aplicação", "#FFFFFF", "#2E74B5", font_map=fonts)
        flow_node(draw, (300, 210, 505, 340), "2. Validar", "Cron / payload / dependências", "#EDF4FC", "#2E74B5", font_map=fonts)
        flow_node(draw, (555, 210, 760, 340), "3. Persistir", "SQLite crontab.db", "#FFFFFF", "#21BA45", font_map=fonts)
        flow_node(draw, (810, 210, 1015, 340), "4. Gerar staging", "Ficheiro cron pretendido", "#FFFFFF", "#5A6A83", font_map=fonts)
        flow_node(draw, (1065, 210, 1270, 340), "5. Confirmar", "Validação / recarga do scheduler", "#EDF4FC", "#2E74B5", font_map=fonts)
        flow_node(draw, (1320, 210, 1555, 340), "6. Instalar", "Crontab publicado", "#EAF4EC", "#21BA45", font_map=fonts)
        flow_arrow(draw, (250, 275, 300, 275), font_map=fonts)
        flow_arrow(draw, (505, 275, 555, 275), font_map=fonts)
        flow_arrow(draw, (760, 275, 810, 275), font_map=fonts)
        flow_arrow(draw, (1015, 275, 1065, 275), font_map=fonts)
        flow_arrow(draw, (1270, 275, 1320, 275), font_map=fonts)
        flow_node(draw, (555, 470, 760, 600), "Falha / rollback", "Restaurar ambiente e staging", "#FDECEC", "#DB2828", font_map=fonts)
        flow_arrow(draw, (657, 340, 657, 470), label="Erro", font_map=fonts)
        flow_arrow(draw, (657, 470, 657, 340), label="Não publicar", font_map=fonts)

    save_flow_image("02_pub_publicacao.png", 1600, 720, publication)

    def execution(draw, fonts):
        size = (1600, 860)
        draw_flow_title(draw, "Fluxo de execução manual ou agendada", size, fonts["title"])
        flow_node(draw, (40, 150, 250, 280), "Início", "Manual / agendada / dependência", "#FFFFFF", "#2E74B5", font_map=fonts)
        flow_node(draw, (300, 150, 510, 280), "Resolver tarefa", "ID / ambiente / parâmetros", "#EDF4FC", "#2E74B5", font_map=fonts)
        flow_node(draw, (560, 150, 770, 280), "Avaliar dependências", "Todas satisfeitas?", "#FFFFFF", "#F2711C", font_map=fonts)
        flow_node(draw, (820, 150, 1030, 280), "Preparar plano", "Legacy / structured / agent", "#FFFFFF", "#2E74B5", font_map=fonts)
        flow_node(draw, (1080, 150, 1290, 280), "Executar", "Timeout / output / recursos", "#FFF6E9", "#F2711C", font_map=fonts)
        flow_node(draw, (1340, 150, 1560, 280), "Resultado terminal", "Sucesso / erro / etc.", "#FFFFFF", "#5A6A83", font_map=fonts)
        flow_arrow(draw, (250, 215, 300, 215), font_map=fonts)
        flow_arrow(draw, (510, 215, 560, 215), font_map=fonts)
        flow_arrow(draw, (770, 215, 820, 215), font_map=fonts)
        flow_arrow(draw, (1030, 215, 1080, 215), font_map=fonts)
        flow_arrow(draw, (1290, 215, 1340, 215), font_map=fonts)
        flow_node(draw, (560, 400, 770, 530), "Bloqueada", "Não iniciar o processo", "#FDECEC", "#DB2828", font_map=fonts)
        flow_arrow(draw, (665, 280, 665, 400), label="Não", font_map=fonts)
        flow_node(draw, (1340, 400, 1560, 530), "Histórico / auditoria", "Estado / duração / output", "#EDF4FC", "#2E74B5", font_map=fonts)
        flow_arrow(draw, (1450, 280, 1450, 400), font_map=fonts)
        flow_node(draw, (1080, 400, 1290, 530), "Reavalia dependentes", "Trigger / gate / propagação", "#FFFFFF", "#21BA45", font_map=fonts)
        flow_arrow(draw, (1395, 530, 1185, 530), font_map=fonts)
        flow_node(draw, (820, 640, 1030, 770), "Enviar alerta", "Perfil SMTP / webhook", "#FDECEC", "#DB2828", font_map=fonts)
        flow_arrow(draw, (665, 530, 665, 705), font_map=fonts)
        flow_arrow(draw, (665, 705, 820, 705), font_map=fonts)
        flow_arrow(draw, (1450, 530, 925, 640), label="Falha", font_map=fonts)

    save_flow_image("03_exec_execucao.png", 1600, 860, execution)

    def dependencies(draw, fonts):
        size = (1600, 820)
        draw_flow_title(draw, "Fluxo de dependências e propagação", size, fonts["title"])
        flow_node(draw, (55, 190, 300, 325), "A — Extrair", "Terminou com sucesso / erro", "#FFFFFF", "#2E74B5", font_map=fonts)
        flow_node(draw, (430, 190, 675, 325), "Avaliar condição", "success / error / any", "#EDF4FC", "#2E74B5", font_map=fonts)
        flow_node(draw, (805, 190, 1050, 325), "B — Carregar", "Dependente de A", "#FFFFFF", "#F2711C", font_map=fonts)
        flow_node(draw, (1180, 190, 1425, 325), "C — Relatório", "Dependente de B", "#FFFFFF", "#21BA45", font_map=fonts)
        flow_arrow(draw, (300, 255, 430, 255), font_map=fonts)
        flow_arrow(draw, (675, 255, 805, 255), label="Cumprida", font_map=fonts)
        flow_arrow(draw, (1050, 255, 1180, 255), label="Cumprida", font_map=fonts)
        flow_node(draw, (805, 480, 1050, 615), "B — Bloqueado", "Não executar sobre dados incompletos", "#FDECEC", "#DB2828", font_map=fonts)
        flow_arrow(draw, (675, 325, 805, 480), label="Não cumprida", font_map=fonts)
        flow_arrow(draw, (1050, 615, 1180, 615), label="Propagar bloqueio", font_map=fonts)
        flow_node(draw, (1180, 480, 1425, 615), "C — Bloqueado", "Motivo herdado / cadeia", "#FDECEC", "#DB2828", font_map=fonts)
        flow_node(draw, (430, 480, 675, 615), "Executar mesmo assim", "Manual + nota obrigatória", "#FFF6E9", "#F2711C", font_map=fonts)
        flow_arrow(draw, (805, 548, 675, 548), label="Opção manual", font_map=fonts)
        flow_arrow(draw, (675, 480, 805, 325), label="Resultado real", font_map=fonts)

    save_flow_image("04_dep_dependencias.png", 1600, 820, dependencies)


create_flow_images()


for sec in doc.sections:
    p = sec.header.paragraphs[0]
    p.alignment = WD_ALIGN_PARAGRAPH.RIGHT
    r = p.add_run("Crontab UI — Documentação Técnica e Operacional | Uso Interno")
    r.font.size = Pt(8)
    r.font.color.rgb = RGBColor.from_string(GREY)
    p = sec.footer.paragraphs[0]
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    r = p.add_run("Confidencial — Uso Interno | Página ")
    r.font.size = Pt(8)
    r.font.color.rgb = RGBColor.from_string(GREY)
    add_field(p, "PAGE")
    r = p.add_run(" de ")
    r.font.size = Pt(8)
    r.font.color.rgb = RGBColor.from_string(GREY)
    add_field(p, "NUMPAGES")


p = doc.add_paragraph()
p.alignment = WD_ALIGN_PARAGRAPH.CENTER
p.paragraph_format.space_before = Pt(220)
r = p.add_run("Crontab UI")
r.bold = True
r.font.size = Pt(30)
r.font.color.rgb = RGBColor.from_string(NAVY)
p = doc.add_paragraph()
p.alignment = WD_ALIGN_PARAGRAPH.CENTER
r = p.add_run("Documentação Técnica e Operacional")
r.bold = True
r.font.size = Pt(22)
r.font.color.rgb = RGBColor.from_string(BLUE)
p = doc.add_paragraph()
p.alignment = WD_ALIGN_PARAGRAPH.CENTER
r = p.add_run("Gestão web de tarefas cron, execuções, dependências e operações")
r.font.size = Pt(16)
r.font.color.rgb = RGBColor.from_string(GREY)

doc.add_paragraph()
table(
    ["Campo", "Informação"],
    [
        ["Solução", "Crontab UI"],
        ["Código do projecto", "Kowts/crontab-ui"],
        ["Área", "Operações, Manutenção e Automação"],
        ["Versão do projecto", "0.8.0 / dependências na próxima versão"],
        ["Versão da documentação", "1.7"],
        ["Data", "26 de Dezembro de 2026"],
        ["Classificação", "Uso Interno"],
    ],
    [Cm(5), Cm(12)],
)
doc.add_page_break()

heading("Índice")
p = doc.add_paragraph()
add_field(p, 'TOC \\o "1-3" \\h \\z \\u')
paragraph("Clique em Actualizar campo no Microsoft Word para apresentar o índice.")
doc.add_page_break()

heading("Controlo do Documento")
heading("Histórico de versões", 2)
table(
    ["Versão", "Data", "Autor", "Alterações"],
    [
        ["1.0", "26-12-2026", "Equipa de desenvolvimento", "Documentação inicial da arquitectura, funcionamento, operação e funcionalidades do Crontab UI."],
        ["1.1", "26-12-2026", "Equipa de desenvolvimento", "Ampliação da arquitectura, máquina de estados, contratos HTTP, dependências, deployment, recuperação, testes e anexos operacionais."],
        ["1.2", "26-12-2026", "Equipa de desenvolvimento", "Inclusão de diagramas técnicos de arquitectura, publicação, execução e propagação de dependências."],
        ["1.3", "27-12-2026", "Equipa de desenvolvimento", "Adição do process_code obrigatório às tarefas criadas/editadas, API e formulários; compatibilidade na importação/restauro."],
        ["1.4", "27-12-2026", "Equipa de desenvolvimento", "Actualização das capturas da lista, formulário e painel de execução para mostrar o process_code."],
        ["1.5", "27-12-2026", "Equipa de desenvolvimento", "Reposicionamento dos códigos nas capturas e instruções reproduzíveis para regenerar a documentação."],
        ["1.6", "27-12-2026", "Equipa de desenvolvimento", "Regra final de process_code obrigatório na criação/edição e compatibilidade na importação/restauro."],
        ["1.7", "28-12-2026", "Equipa de desenvolvimento", "Suporte opcional a PostgreSQL, configuração pendente, migração controlada e perfil Docker dedicado."],
        ["1.6", "27-12-2026", "Equipa de desenvolvimento", "Regra final de process_code obrigatório na criação/edição e compatibilidade explícita de importação/restauro."],
    ],
)
heading("Objectivo e âmbito", 2)
paragraph(
    "Este documento descreve o Crontab UI como aplicação web para gestão de tarefas cron, execução manual e "
    "agendada, ambientes de execução, auditoria, notificações e operação segura. Inclui a API HTTP integrada, "
    "o modelo SQLite, a publicação no crontab e os principais fluxos operacionais."
)
callout(
    "Aviso de segurança",
    "Executar uma tarefa equivale a executar o respectivo comando com os privilégios do processo do serviço. "
    "Só administradores autorizados devem criar e publicar comandos.",
    fill="FDECEC",
    bar=RED,
)

heading("1. Visão geral")
paragraph(
    "O Crontab UI oferece uma interface web para criar, rever, publicar e executar tarefas, substituindo a edição "
    "directa de ficheiros cron por uma gestão controlada por permissões. As alterações são guardadas localmente "
    "antes de serem publicadas no agendador."
)
heading("1.1 Funcionalidades principais", 2)
bullet("Dashboard operacional com saúde do agendador e actividade recente.")
bullet("Lista pesquisável e filtrável de tarefas.")
bullet("Calendário semanal de execuções previstas.")
bullet("Execuções manuais com histórico, cancelamento e parâmetros.")
bullet("Tarefas `command` legadas e tarefas estruturadas com argv.")
bullet("Ambientes de execução e destinos local, nativo ou agente Ubuntu.")
bullet("Dependências entre processos do Executor.")
bullet("Perfis SMTP, alertas por tarefa e notificações por falha ou sucesso.")
bullet("RBAC, propriedade das tarefas, sessões revogáveis e auditoria.")
bullet("Backups, importação/exportação, restauro e migração SQLite.")
bullet("Código externo obrigatório process_code para integração com a Automation Hub na criação e edição.")

heading("1.2 Fluxo operacional", 2)
paragraph(
    "A tarefa é criada ou alterada na interface, validada pelo servidor, guardada na base SQLite e marcada como "
    "alteração local. A publicação gera o ficheiro de staging, valida-o com o agendador e instala-o no crontab."
)

heading("2. Arquitectura")
heading("2.1 Componentes", 2)
table(
    ["Componente", "Responsabilidade"],
    [
        ["bootstrap.js", "Inicia o serviço e o processo principal."],
        ["app.js", "Constrói a aplicação Express; exporta createApp() e startServer()."],
        ["routes.js", "Define os caminhos públicos e a base URL."],
        ["crontab.js", "Orquestra tarefas, execução, histórico, notificações e publicação."],
        ["execution.js", "Executa comandos legados e processos estruturados."],
        ["lib/database.js", "SQLite, migrações, históricos e armazenamento de utilizadores."],
        ["scheduler.js", "Interação com Supercronic ou crontab nativo."],
        ["views/", "Templates EJS da interface web."],
        ["public/", "CSS, JavaScript e recursos estáticos."],
        ["config/", "Validações, i18n, limites e políticas."],
    ],
)
heading("2.2 Stack técnica", 2)
table(
    ["Camada", "Tecnologia"],
    [
        ["Servidor", "Node.js 20+, Express 5"],
        ["Base de dados", "SQLite 11.10.0 através de better-sqlite3"],
        ["Interface", "EJS, Bootstrap 5, jQuery e JavaScript"],
        ["Cron", "cron-parser, cronstrue e Supercronic em Docker"],
        ["Execução", "child_process, argv separado e políticas nativas"],
        ["Correio", "Nodemailer e perfis SMTP/SMTPS"],
        ["Testes", "Vitest e Supertest"],
    ],
)

heading("2.3 Topologia de processos", 2)
table(
    ["Componente", "Processo", "Dados", "Responsabilidade"],
    [
        ["Web", "Node.js / Express", "crontab.db, environment, logs", "UI, autenticação, validação, RBAC, publicação e API."],
        ["Scheduler", "Supercronic ou crontab do sistema", "Ficheiro cron publicado", "Interpreta horários e inicia o runner."],
        ["Runner agendado", "crontab-ui-runner.js", "Crontab DB e logs", "Resolve uma tarefa, aplica dependências e executa."],
        ["Executores", "child_process / cgroup / agente", "stdout, stderr e estado", "Inicia e termina processos dependentes do destino."],
        ["Mailer", "crontab-ui-mailer.js", "Perfis SMTP e anexos", "Entrega alertas sem alterar o resultado da tarefa."],
        ["Supervisor", "PID 1 em Docker", "Gestão dos filhos", "Mantém web e scheduler separadamente conforme o deployment."],
    ],
)
heading("2.4 Fluxo de dados", 2)
numbered("O browser envia o payload mutável para a aplicação Express.")
numbered("Middleware valida autenticação, papel, CSRF, ID e ownership.")
numbered("O servidor normaliza e valida cron, correio, execução e dependências.")
numbered("O documento é persistido em SQLite como JSON da tarefa.")
numbered("A publicação gera um ficheiro cron temporário e aguardado pelo agendador.")
numbered("O scheduler chama o runner para o ID da tarefa.")
numbered("O runner prepara o plano de execução e grava histórico, output e auditoria.")
numbered("O resultado pode reeavaliar tarefas dependentes ou enviar um alerta.")
callout(
    "Autoridade operacional",
    "SQLite é a autoridade da configuração actual da aplicação; o ficheiro cron instalado é a autoridade do scheduler. "
    "Uma publicação só é considerada concluída depois da confirmação ou da validação do agendador.",
    fill="EDF4FC",
    bar=BLUE,
)
add_picture("flows/01_arq_arquitectura.png", "Figura 3 — Arquitectura lógica e fluxos de dados do Crontab UI.", 16.5)

heading("3. Páginas e funcionalidades")
heading("3.1 Dashboard", 2)
paragraph(
    "Apresenta saúde do agendador, tarefas activas, execuções nas últimas 24 horas, taxa de sucesso, próximos "
    "arranques, tarefas que precisam de atenção e actividade recente."
)
heading("3.2 Tarefas", 2)
paragraph(
    "Permite criar, editar, duplicar, activar, desactivar, executar e remover tarefas. O estado de publicação distingue "
    "alterações locais da configuração publicada no crontab."
)
add_picture("task-list-dark.png", "Figura 1 — Lista de tarefas, códigos dos processos e estados operacionais.")
add_picture("new-task-dark.png", "Figura 1A — Formulário de criação com código opcional do processo.")
heading("3.3 Calendário", 2)
paragraph(
    "Mostra uma previsão semanal das tarefas activas e publicadas. O calendário usa o fuso horário local do servidor "
    "e não deve ser confundido com um histórico de execuções."
)
heading("3.4 Execuções", 2)
paragraph(
    "O painel de execução mostra última execução, última execução com sucesso, duração, código de saída, falhas "
    "consecutivas, próximo horário e histórico recente."
)
add_picture("execution-panel-dark.png", "Figura 2 — Painel de execução com código do processo e histórico.")
heading("3.5 Ambiente e utilizadores", 2)
bullet("Ambientes de execução definem runtime, destino, executável e directório.")
bullet("Utilizadores SQLite têm papéis viewer, executor, operator ou admin.")
bullet("Definições permitem variáveis de ambiente, storage, migração e backups.")

heading("4. Tarefas e publicação")
heading("4.1 Tarefa command", 2)
paragraph(
    "Uma tarefa legado guarda um comando completo e usa o executor com shell do sistema. O comando é submetido "
    "às políticas de timeout, output e recursos."
)
heading("4.2 Tarefa estruturada", 2)
paragraph(
    "Uma tarefa estruturada guarda ambiente, script, argumentos, directório, timeout e parâmetros manuais separados. "
    "Os argumentos são entregues como argv, sem serem interpretados como linha de comandos."
)
heading("4.3 Ciclo de publicação", 2)
numbered("Guardar ou alterar a tarefa localmente.")
numbered("Rever as alterações na interface.")
numbered("Gerar o ficheiro cron pretendido.")
numbered("Validar a configuração.")
numbered("Confirmar a recarga pelo scheduler.")
numbered("Marcar as tarefas pretendidas como publicadas.")
callout(
    "Atomicidade",
    "Em caso de erro, o ambiente e o ficheiro de staging são restaurados; novas tarefas não devem ficar publicadas.",
)
add_picture("flows/02_pub_publicacao.png", "Figura 5 — Fluxo de criação, publicação, confirmação e rollback.", 16.5)

heading("4.4 Estrutura persistida", 2)
table(
    ["Campo", "Uso"],
    [
        ["_id", "Identificador UUID usado por scheduler, histórico e APIs."],
        ["name", "Nome operacional apresentado na interface."],
        ["process_code", "Código externo obrigatório e único usado pela Automation Hub na criação e edição."],
        ["command", "Comando legado; ausente em tarefas estruturadas."],
        ["execution_mode", "command ou structured."],
        ["structured_execution", "Ambiente, script, argumentos, diretório e timeout."],
        ["schedule", "Expressão cron ou @reboot."],
        ["stopped", "Retira a tarefa da publicação do cron."],
        ["logging", "Habilita logs persistentes separados."],
        ["mailing", "Perfil, política e limiares de alerta."],
        ["dependencies", "Lista de dependências do processo."],
        ["owner / createdBy", "Ownership e auditoria da tarefa."],
        ["saved / needsPublishReview", "Estado local e revisão após restauro/importação."],
    ],
)

heading("5. Execução")
heading("5.1 Execução manual", 2)
paragraph(
    "A execução manual recebe um actor, parâmetros opcionais e um identificador de operação. O estado fica persistido "
    "enquanto a execução decorre e termina como sucesso, erro, timeout, cancelamento, interrupção ou limite de output."
)
heading("5.2 Execução agendada", 2)
paragraph(
    "O runner agendado resolve a tarefa por ID, verifica o ambiente e executa pela cadeia legacy ou estruturada.")
heading("5.3 Destinos", 2)
table(
    ["Destino", "Comportamento"],
    [
        ["container-local", "Execução no contentor local."],
        ["native-local", "Execução nativa no Linux, sujeita a cgroups e políticas."],
        ["ubuntu-local", "Execução delegada ao agente Ubuntu e validada por perfil."],
    ],
)
heading("5.4 Limites", 2)
bullet("Timeout global ou timeout próprio da tarefa estruturada.")
bullet("Limite de bytes de stdout/stderr.")
bullet("Limites opcionais de memória, CPU e processos.")
bullet("Grace period antes de SIGKILL.")
bullet("Retenção da história por quantidade e idade.")

heading("5.5 Máquina de estados", 2)
table(
    ["Estado", "Transições válidas", "Terminal"],
    [
        ["pending", "running, cancelled, interrupted", "Não"],
        ["running", "completed, failed, timeout, cancelled, interrupted, output_limit", "Não"],
        ["completed", "Nenhuma", "Sim"],
        ["failed", "Nenhuma", "Sim"],
        ["timeout", "Nenhuma", "Sim"],
        ["cancelled", "Nenhuma", "Sim"],
        ["interrupted", "Nenhuma", "Sim"],
        ["output_limit", "Nenhuma", "Sim"],
        ["blocked", "Nenhuma", "Sim"],
    ],
)
heading("5.6 Tratamento do output", 2)
bullet("stdout e stderr são limitados em memória e, para tarefas legacy, registados em ficheiros.")
bullet("Um output que excede o limite termina a execução e produz estado output_limit.")
bullet("A falha de persistência do output é auditada sem alterar o resultado do processo.")
bullet("Logs rotativos respeitam LOG_MAX_BYTES e LOG_ROTATION_COUNT.")
bullet("Histórico por tarefa respeita EXECUTION_HISTORY_PER_JOB e LOG_RETENTION_DAYS.")
add_picture("flows/03_exec_execucao.png", "Figura 6 — Fluxo de execução, estado terminal, histórico e dependentes.", 16.5)

heading("6. Dependências entre tarefas")
heading("6.1 Definição", 2)
table(
    ["Campo", "Valores", "Descrição"],
    [
        ["jobId", "ID da tarefa", "Tarefa requerida pelo dependente."],
        ["condition", "success / error / any", "Resultado exigido à última execução elegível."],
        ["mode", "after / before", "Arranca a seguir ou verifica antes de arrancar."],
        ["validityMinutes", "vazio ou 1–10080", "Janela temporal do resultado."],
    ],
)
heading("6.2 Validade", 2)
paragraph(
    "Sem validade, o resultado requerido tem de terminar depois da última execução real da tarefa dependente."
)
paragraph(
    "Com validade, a última execução elegível tem de terminar dentro dos minutos configurados."
)
heading("6.3 Comportamento", 2)
bullet("Todas as dependências têm de estar satisfeitas.")
bullet("Dependência não satisfeita cria uma execução com estado Bloqueado.")
bullet("O estado bloqueado propaga-se às tarefas dependentes.")
bullet("O modo after reavalia e inicia automaticamente o dependente.")
bullet("O modo before verifica apenas no arranque manual ou agendado.")
bullet("Uma execução manual pode usar Executar mesmo assim mediante uma nota.")
heading("6.4 Segurança", 2)
paragraph(
    "Ciclos, dependências duplicadas, IDs desconhecidos e modos inválidos são rejeitados. Os dependentes não podem "
    "usar dependências para executar tarefas fora do Executor."
)

heading("6.5 Avaliação detalhada", 2)
numbered("Obter a última execução elegível do processo requerido.")
numbered("Excluir execuções bloqueadas da avaliação operacional.")
numbered("Confirmar que o estado é terminal.")
numbered("Confirmar que o estado e a condição configurada coincidem.")
numbered("Se a validade estiver vazia, comparar completedAt com a última execução real do dependente.")
numbered("Se existir validade, verificar completedAt dentro da janela.")
numbered("Repetir para todas as dependências.")
numbered("Só iniciar ou reenviar o dependente quando todas estiverem satisfeitas.")
table(
    ["Condição", "completed", "failed / timeout / cancelled", "blocked"],
    [
        ["success", "Satisfaz", "Não satisfaz", "Não satisfaz"],
        ["error", "Não satisfaz", "Satisfaz", "Não satisfaz"],
        ["any", "Satisfaz", "Satisfaz", "Não satisfaz"],
    ],
)
callout(
    "Exemplo",
    "Se «Extrair facturas» falhar e «Carregar facturas» exigir success, o carregamento fica bloqueado. "
    "A cadeia seguinte também fica bloqueada até haver um novo resultado elegível ou uma execução forçada.",
)
add_picture("flows/04_dep_dependencias.png", "Figura 7 — Encadeamento, bloqueio e propagação de dependências.", 16.5)

heading("6.6 Código externo process_code", 2)
paragraph(
    "Uma tarefa pode transportar process_code, por exemplo ETL-DSI-063, para que a Automation Hub identifique "
    "o mesmo processo entre plataformas. O campo coexiste com o ID interno _id e não o substitui."
)
bullet("Obrigatório na criação e edição; importação/restauro mantém compatibilidade com dados antigos.")
bullet("Normalizado removendo espaços nas extremidades.")
bullet("Aceita 1–64 letras, dígitos, pontos, underscores, hífenes ou dois-pontos.")
bullet("Único por comparação sem diferenciar maiúsculas e minúsculas.")
bullet("Duplicados são recusados ao guardar e ao importar.")
bullet("Limpar o campo remove o código sem alterar o agendamento ou o ID interno.")

heading("7. Histórico e saída")
paragraph(
    "O histórico guarda operação, tarefa, origem, actor, estado, duração, códigos, sinal, timeout, output excedido "
    "e metadados do runner."
)
table(
    ["Estado", "Significado"],
    [
        ["pending", "Execução pendente."],
        ["running", "Processo em execução."],
        ["completed", "Terminou com sucesso."],
        ["failed", "Terminou com erro."],
        ["timeout", "Terminou por timeout."],
        ["cancelled", "Terminada pelo utilizador."],
        ["interrupted", "Interrompida por reinício do serviço."],
        ["output_limit", "Interrompida pelo limite de output."],
        ["blocked", "Não arrancou por dependência."],
    ],
)

heading("8. Autenticação e autorização")
heading("8.1 Sessão", 2)
paragraph(
    "A aplicação suporta credenciais de ambiente ou utilizadores SQLite. Em produção, a autenticação é obrigatória "
    "fora de loopback. A sessão é assinada, HttpOnly e apoiada por um registo revogável."
)
heading("8.2 Papéis", 2)
table(
    ["Perfil", "Capacidade"],
    [
        ["viewer", "Consultar tarefas próprias e logs permitidos."],
        ["executor", "Consultar e executar tarefas próprias."],
        ["operator", "Gerir tarefas próprias quando explicitamente permitido."],
        ["admin", "Gestão global, utilizadores, ambientes, importação e publicação."],
    ],
)
paragraph(
    "As páginas podem esconder ações, mas o servidor continua a impor todas as autorizações em todas as rotas."
)
heading("8.3 Matrizes de autorização", 2)
table(
    ["Operação", "viewer", "executor", "operator", "admin"],
    [
        ["Ver tarefa própria", "Sim", "Sim", "Sim", "Sim"],
        ["Executar tarefa própria", "Não", "Sim", "Com ALLOW_OPERATOR_TASK_EXECUTION", "Sim"],
        ["Criar/editar tarefa própria", "Não", "Não", "Com ALLOW_OPERATOR_TASK_EXECUTION", "Sim"],
        ["Gerir utilizadores", "Não", "Não", "Não", "Sim"],
        ["Gerir ambientes", "Não", "Não", "Não", "Sim"],
        ["Importar/exportar/restaurar", "Não", "Não", "Não", "Sim"],
    ],
)
heading("8.4 Proteções de sessão", 2)
bullet("O cookie é HttpOnly, assinado e usa Secure em produção TLS.")
bullet("Uma sessão é revogada por logout, mudança de palavra-passe, mudança de perfil ou desactivação.")
bullet("A ausência do registo no servidor invalida a sessão, mesmo que a assinatura seja válida.")
bullet("A alteração da última conta administradora activa é bloqueada.")

heading("9. Correio e alertas")
paragraph(
    "Os perfis SMTP são guardados no servidor e os documentos das tarefas guardam apenas profileId e política."
)
table(
    ["Política", "Envia"],
    [
        ["onFailure", "Apenas em falha."],
        ["onSuccess", "Apenas em sucesso."],
        ["always", "Em sucesso e falha."],
    ],
)
paragraph(
    "Alertas de falha podem exigir um número consecutivo de falhas e aplicar cooldown. Uma execução bem-sucedida "
    "limpa o incidente. Bloqueios por dependência podem usar o perfil da tarefa e enviam um alerta próprio."
)

heading("10. Persistência, backup e importação")
heading("10.1 SQLite", 2)
paragraph(
    "Tarefas, execuções, utilizadores, sessões, ambientes e estados de alerta são guardados na base crontab.db."
)
heading("10.2 Migrações", 2)
paragraph(
    "As alterações de esquema são migrações aditivas versionadas. A migração 0005_process_dependencies acrescenta "
    "metadados ao histórico das dependências."
)
heading("10.3 Backups e importação", 2)
bullet("Backup cria uma snapshot consistente e integridade-verificada.")
bullet("Restauro gera cópia de segurança da configuração actual.")
bullet("Importação pode combinar ou substituir a configuração.")
bullet("Dependências são omitidas da exportação de configuração.")
bullet("Importação válida revalida tarefas, ambientes e gráficos.")

heading("10.4 Contratos de restauro", 2)
table(
    ["Situação", "Resultado"],
    [
        ["Restauro de backup", "Tarefas são marcadas para revisão de publicação."],
        ["Importação merge", "Mantém tarefas existentes e aplica adições válidas."],
        ["Importação replace", "Substitui a configuração depois do backup automático."],
        ["Ambiente desconhecido", "Importação estruturada é rejeitada."],
        ["Dependência desconhecida", "Gráfico não pode ser restaurado/importado."],
        ["Ciclo", "Restauro é rejeitado pela validação do gráfico."],
    ],
)

heading("10.5 PostgreSQL opcional", 2)
paragraph(
    "O PostgreSQL pode substituir o SQLite após teste, migração e reinício. SQLite continua a ser o motor por omissão "
    "e o motor activo não muda só por guardar uma configuração."
)
table(
    ["Componente", "Comportamento"],
    [
        ["Configuração activa", "Lida no arranque pelas variáveis do processo."],
        ["Configuração pendente", "Guardada no volume e apresentada na página de base de dados."],
        ["Testar", "Abre uma ligação curta e mostra a versão do servidor."],
        ["Migrar", "Cria o schema, copia dados e acerta as sequências."],
        ["Guardar", "Testa novamente e grava a configuração para o reinício seguinte."],
        ["Password", "Nunca devolvida pela API; enviada apenas ao testar, migrar ou guardar."],
        ["Arranque", "Falha fechado se PostgreSQL foi configurado mas não está acessível."],
    ],
)

heading("11. Configuração e deployment")
heading("11.1 Variáveis principais", 2)
table(
    ["Variável", "Finalidade"],
    [
        ["HOST / PORT / BASE_URL", "Listener e prefixo público."],
        ["CRON_DB_PATH", "Diretório persistente privado da aplicação."],
        ["CRON_PATH", "Directório de staging do crontab."],
        ["AUTH_PROVIDER", "env ou sqlite."],
        ["CSRF_SECRET", "Assinatura da proteção CSRF."],
        ["TRUSTED_PROXY / SSL_CERT / SSL_KEY", "TLS e proxy confiável."],
        ["MAIL_PROFILES_JSON", "Perfis SMTP exclusivos do servidor."],
        ["COMMAND_TIMEOUT_MS", "Timeout global dos comandos."],
        ["COMMAND_MAX_BUFFER", "Limite combinado de output."],
        ["EXECUTION_HISTORY_PER_JOB", "Limite de histórico por tarefa."],
    ],
)
heading("11.2 Deployment", 2)
paragraph(
    "Em produção, manter a aplicação atrás de HTTPS ou proxy confiável, usar CRON_DB_PATH persistente e nunca "
    "montar o crontab do anfitrião no contentor. A publicação deve ser feita pelo fluxo da aplicação."
)
heading("11.3 Perfis Docker", 2)
table(
    ["Perfil", "Composição", "Uso"],
    [
        ["Padrão", "Web, scheduler e Supervisor no mesmo contentor", "Instalação simples."],
        ["Desenvolvimento", "Exposição loopback e build local", "Desenvolvimento, não produção."],
        ["Só leitura", "Root filesystem só de leitura e tmpfs limitado", "Hardening opcional."],
        ["Split", "Web e scheduler em contentores separados", "Isolamento; volume partilhado e heartbeat."],
        ["Agente Ubuntu", "Web/container + agente UDS/HMAC externo", "Execuções estruturadas Ubuntu."],
    ],
)
heading("11.4 Sequência de arranque", 2)
numbered("Validar Node, transporte, autenticação e segredo CSRF.")
numbered("Abrir SQLite e aplicar migrações aditivas.")
numbered("Carregar utilizadores, ambientes e perfis SMTP.")
numbered("Criar directórios privados de dados e logs.")
numbered("Restaurar a agenda persistida quando aplicável.")
numbered("Iniciar scheduler, watchdog e servidor web.")
numbered("Marcar o serviço disponível apenas depois das verificações.")

heading("12. Operação")
heading("12.1 Verificação diária", 2)
bullet("Consultar /healthz e /diagnostics.")
bullet("Confirmar scheduler.running.")
bullet("Rever audit.ok.")
bullet("Verificar tarefas bloqueadas e falhas consecutivas.")
bullet("Confirmar exportação e copia externa de backups.")
heading("12.2 Problemas comuns", 2)
table(
    ["Sintoma", "Verificação"],
    [
        ["Tarefa não corre", "Scheduler, ficheiro pretendido/instalado e estado publicado."],
        ["Tarefa falha", "Painel de execução, output e auditoria."],
        ["Processo bloqueado", "Dependências, última execução elegível e validade."],
        ["Email não enviado", "Perfil, política, cooldown e eventos mail."],
        ["Output em falta", "Permissões e capacidade do directório de logs."],
        ["Manual rejeitada 409", "Execução simultânea ou política MANUAL_RUN_CONCURRENCY."],
    ],
)
heading("12.3 Diagnóstico", 2)
paragraph(
    "Os erros HTTP devem mostrar o request ID ou operation ID. Esses identificadores permitem localizar a operação "
    "no diário de auditoria e correlacionar execuções, alterações e envios de correio."
)

heading("12.4 Runbook de publicação", 2)
numbered("Fazer backup da configuração e confirmar cópia externa.")
numbered("Rever todas as tarefas locais e dependências.")
numbered("Gerar a pré-visualização pretendida.")
numbered("Publicar e aguardar a confirmação do scheduler.")
numbered("Comparar agenda pretendida e instalada.")
numbered("Executar uma tarefa sintética não destrutiva.")
numbered("Confirmar /diagnostics, logs e auditoria.")
heading("12.5 Runbook de recuperação", 2)
numbered("Parar o serviço sem fazer deploy em produção.")
numbered("Escolher rollback de aplicação ou restauro de dados.")
numbered("Usar imagem/versionamento aprovado e nunca tracking de main.")
numbered("Restaurar backup externo para volume novo quando necessário.")
numbered("Rever tarefas e dependências antes da publicação.")
numbered("Reexecutar o diagnóstico e uma tarefa sintética.")

heading("13. Segurança")
bullet("CSRF em operações mutáveis.")
bullet("Helmet e CSP.")
bullet("Autenticação obrigatória fora de loopback.")
bullet("Sessões revogáveis.")
bullet("Validação de payload, cron e IDs.")
bullet("Exportação de output sem incluir o comando.")
bullet("Argumentos estruturados sem shell.")
bullet("Permissões por tarefa e ownership.")
bullet("Perfis SMTP sem credenciais nos documentos das tarefas.")

heading("14. Testes e validação")
table(
    ["Tipo", "Ferramenta", "Cobertura"],
    [
        ["Unitários", "Vitest", "Validação, estados, dependências e configurações."],
        ["Integração HTTP", "Supertest", "Rotas, RBAC, CSRF e APIs."],
        ["SQLite", "better-sqlite3", "Migrações, retenção e recuperação."],
        ["Lint", "ESLint", "Qualidade do JavaScript."],
        ["Cobertura", "Vitest coverage", "Limites globais definidos no projecto."],
    ],
)
paragraph(
    "Nesta estação Windows, validar lógica, API e SQLite. Execução nativa Linux, agente Ubuntu, Docker e Chromium "
    "ficam fora da validação local até haver ambiente disponível."
)
heading("14.1 Evidência de validação", 2)
table(
    ["Comando", "Escopo", "Resultado esperado"],
    [
        ["npm run lint", "ESLint global", "Sem erros."],
        ["npx vitest run --no-file-parallelism", "Suite Vitest", "Todos os testes aprovados."],
        ["npm run test:coverage", "Cobertura", "Limiares 70% linhas/funções/declarações e 65% ramos."],
        ["git diff --check", "Diff", "Sem problemas de whitespace."],
        ["npm run test:docker-*", "Docker Linux", "Executar apenas em Docker Linux."],
    ],
)
heading("14.2 Cenários de regressão relevantes", 2)
bullet("Ciclo de dependência directo e indirecto.")
bullet("Processo dependente sem execução elegível.")
bullet("Sucesso, erro e qualquer resultado.")
bullet("Validade vazia e janela em minutos.")
bullet("Arranque trigger único em corrida concorrente.")
bullet("Gate manual, agendado e forçado.")
bullet("Propagação bloqueada em cadeia.")
bullet("Execução forçada com nota.")
bullet("Exportação sem dependências.")

heading("15. Limitações")
bullet("Windows valida interface e SQLite, mas não confirma a execução nativa, crontab ou Docker.")
bullet("Dependências só funcionam entre processos do Executor.")
bullet("Dependências não entram na exportação da configuração.")
bullet("Tarefas agendadas do Windows não podem ser pré-requisitos.")
bullet("Tarefas estruturadas do Ubuntu podem ter limitações de parâmetros.")
bullet("A validade depende da retenção e das execuções terminalmente gravadas.")

heading("16. Riscos e melhorias")
table(
    ["Risco", "Mitigação"],
    [
        ["Publicar comando destrutivo", "Permissões, revisão, ownership e confirmação da publicação."],
        ["Cadeia processa dados incompletos", "Dependências, estado bloqueado e propagação."],
        ["Execução forçada indevida", "Nota obrigatória e registo no histórico/auditoria."],
        ["SQLite corrompido", "Backups verificados, restauro e migrações aditivas."],
        ["Scheduler indisponível", "Heartbeat, /diagnostics e watchdog."],
        ["Falha SMTP", "Auditoria separada do resultado da tarefa."],
    ],
)

heading("Anexo A — Rotas principais")
table(
    ["Rota", "Finalidade"],
    [
        ["/healthz", "Prova técnica HTTP limitada a loopback."],
        ["/diagnostics", "Scheduler, audit, web e agente."],
        ["/tasks", "Interface de tarefas."],
        ["/save", "Guardar tarefa localmente."],
        ["/runjob", "Executar ou bloquear tarefa manualmente."],
        ["/executions", "Painel e histórico de execuções."],
        ["/api/execution-environments", "Catálogo de ambientes."],
        ["/api/users", "Gestão de utilizadores SQLite."],
        ["/export", "Exportar configuração sem dependências."],
        ["/import", "Importar, verificar e aplicar configuração."],
        ["/audit", "Pesquisa de auditoria."],
    ],
)

heading("Anexo B — Migrações")
table(
    ["Migração", "Conteúdo"],
    [
        ["0001_execution_environments", "Ambientes e destinos de execução."],
        ["0002_native_local_target", "Destino native-local."],
        ["0003_sqlite_users", "Utilizadores, papéis e sessões."],
        ["0004_execution_run_parameters", "Valores dos parâmetros no histórico."],
        ["0005_process_dependencies", "Origem, razão, fonte e nota forçada das dependências."],
    ],
)

heading("Anexo C — Matriz de rotas HTTP")
table(
    ["Grupo", "Método", "Rota", "Autorização"],
    [
        ["Tarefas", "GET", "/tasks", "viewer"],
        ["Tarefas API", "GET", "/api/tasks", "viewer"],
        ["Tarefas API", "GET", "/api/tasks/:id", "viewer + read"],
        ["Tarefas", "POST", "/save", "operator/admin + write"],
        ["Tarefas", "POST", "/runjob", "executor/admin + execute"],
        ["Tarefas", "POST", "/stop, /start", "operator/admin + write"],
        ["Tarefas", "POST", "/remove", "operator/admin + write"],
        ["Execuções", "GET", "/executions?id=", "viewer + read"],
        ["Execuções", "GET", "/runjob/status", "viewer"],
        ["Execuções", "POST", "/runjob/cancel", "executor/admin"],
        ["Cron", "GET", "/preview_crontab, /installed_crontab", "conforme papel"],
        ["Cron", "POST", "/crontab", "admin"],
        ["Ambientes", "GET/POST/PATCH/DELETE", "/api/execution-environments*", "viewer/admin"],
        ["Utilizadores", "GET/POST/PATCH/DELETE", "/api/users*", "admin"],
        ["Importação", "POST", "/import, /import_crontab", "admin"],
        ["Backups", "POST/GET", "/backup, /restore_backup, /delete", "admin"],
        ["Exportação", "GET", "/export", "admin"],
        ["Auditoria", "GET", "/audit", "admin"],
        ["Diagnóstico", "GET", "/diagnostics, /healthz", "loopback"],
        ["Sessão", "POST", "/login, /logout", "público/autenticado"],
    ],
)

heading("Anexo D — Configuração operacional completa")
table(
    ["Categoria", "Variáveis", "Nota"],
    [
        ["Aplicação", "NODE_ENV, HOST, PORT, BASE_URL, ALLOW_HTTP", "TLS/HTTP e prefixo público."],
        ["Dados", "CRON_DB_PATH, CRON_PATH", "Persistência privada e staging."],
        ["Autenticação", "AUTH_PROVIDER, BASIC_AUTH_* , AUTHZ_ROLE_MAP_JSON", "Env ou SQLite."],
        ["Sessão", "AUTH_SESSION_SECRET, AUTH_SESSION_TTL_MS, CSRF_SECRET", "Segredos persistentes."],
        ["Limite", "LOGIN_RATE_LIMIT_MAX, LOGIN_RATE_LIMIT_WINDOW_MS", "Proteção contra abuso."],
        ["Execução", "COMMAND_TIMEOUT_MS, COMMAND_MAX_BUFFER, COMMAND_KILL_GRACE_MS", "Timeout, output e grace."],
        ["Recursos", "COMMAND_MEMORY_LIMIT_MB, COMMAND_CPU_SECONDS, COMMAND_MAX_PROCESSES", "Safety net ulimit."],
        ["Concorrência", "MANUAL_RUN_CONCURRENCY", "allow ou forbid."],
        ["Logs", "LOG_MAX_BYTES, LOG_ROTATION_COUNT, LOG_RETENTION_DAYS", "Rotação e retenção."],
        ["Histórico", "EXECUTION_HISTORY_PER_JOB", "Limite por tarefa."],
        ["Backups", "BACKUP_RETENTION_COUNT, BACKUP_RETENTION_DAYS, BACKUP_EXTERNAL_DIR", "Cópias locais e externas."],
        ["Correio", "MAIL_PROFILES_JSON, MAIL_MAX_ATTACHMENT_BYTES", "Perfis SMTP e anexos."],
        ["Alerta", "ALERT_WEBHOOK_URL", "Webhook de saúde."],
        ["Estruturado", "STRUCTURED_EXECUTION_ROOTS, STRUCTURED_EXECUTION_EXECUTABLES", "Allowlists obrigatórias."],
        ["Nativo", "NATIVE dispatch, trusted UIDs/GIDs, cgroup wrapper", "Apenas Linux."],
        ["Agente", "CRONTAB_UI_AGENT_HMAC_SECRET, GID, runtime dir", "Agente Ubuntu opcional."],
    ],
)

heading("Anexo E — Critérios de aceitação")
table(
    ["ID", "Cenário", "Critério de aprovação"],
    [
        ["CA-01", "Criação de tarefa", "Payload válido, tarefa local e sem publicação automática."],
        ["CA-02", "Publicação", "Agenda validada, instalada e confirmada pelo scheduler."],
        ["CA-03", "Execução manual", "Operation ID persistido e estado terminal registado."],
        ["CA-04", "Execução agendada", "Runner resolve o ID e grava trigger scheduled."],
        ["CA-05", "Dependência success", "Dependente não arranca com erro ou ausência."],
        ["CA-06", "Dependência failure", "Dependente arranca apenas após erro elegível."],
        ["CA-07", "Dependência any", "Dependente aguarda um resultado terminal elegível."],
        ["CA-08", "Modo after", "Arranque automático único após todas as dependências."],
        ["CA-09", "Modo before", "Validação no arranque manual ou agendado."],
        ["CA-10", "Validade temporal", "Resultado fora da janela não satisfaz."],
        ["CA-11", "Ciclo", "Guardar e importar rejeitam a cadeia circular."],
        ["CA-12", "Execução forçada", "Nota obrigatória e origem forced no histórico."],
        ["CA-13", "Exportação", "Nenhum campo dependencies é escrito no export."],
        ["CA-14", "RBAC", "Middleware bloqueia operação não autorizada."],
        ["CA-15", "Restauro", "Tarefas restauradas exigem revisão antes da publicação."],
        ["CA-16", "process_code válido", "Campo é guardado e devolvido pela API sem alterar o _id."],
        ["CA-17", "process_code duplicado", "Guardar/importar recusam o código com conflito."],
        ["CA-18", "process_code omitido em dados legados", "Importação/restauro pode conservar o legado; criação/edição exige o código."],
    ],
)

heading("Anexo F — Glossário")
table(
    ["Termo", "Definição"],
    [
        ["Tarefa", "Configuração cron ou execução local gerida pelo Crontab UI."],
        ["process_code", "Identificador externo obrigatório na criação/edição e único atribuído à tarefa pela Automation Hub."],
        ["Runner", "Processo que resolve e executa uma tarefa agendada."],
        ["Operation ID", "UUID correlacionado na execução, histórico e auditoria."],
        ["Trigger", "Origem da execução: manual, scheduled ou dependency."],
        ["Dependência", "Regra sobre o último resultado elegível de outra tarefa."],
        ["Bloqueado", "Execução que não iniciou por dependência não satisfeita."],
        ["Forçada", "Execução manual que ignora temporariamente dependências."],
        ["Validade", "Janela temporal ou regra baseada na execução anterior."],
        ["Estruturada", "Tarefa que separa executável, script e argumentos."],
        ["Output limit", "Estado terminal causado pelo limite de bytes."],
        ["Staging", "Ficheiro cron pretendido antes da publicação confirmada."],
        ["Heartbeat", "Marcação periódica usada para verificar um scheduler externo."],
        ["Cooldown", "Intervalo mínimo entre alertas repetidos."],
    ],
)

doc.core_properties.title = "Crontab UI — Documentação Técnica e Operacional"
doc.core_properties.subject = "Arquitectura, operação, segurança e funcionalidades"
doc.core_properties.author = "Equipa de desenvolvimento"
doc.core_properties.keywords = "Crontab UI, cron, tarefas, execuções, SQLite, dependências"

doc.save(OUTPUT)
print(OUTPUT)
