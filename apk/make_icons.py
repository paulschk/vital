"""Génère les icônes PNG de Vital à partir du dessin de icon.svg (anneau + pouls)."""
from PIL import Image, ImageDraw

BG = (11, 12, 16, 255)
TRACK = (31, 41, 55, 255)
BLUE = (59, 130, 246, 255)
WHITE = (244, 244, 245, 255)

S = 1024  # rendu surdimensionné puis réduction


def dessine(taille=S, marge=False):
    img = Image.new("RGBA", (taille, taille), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)

    # fond : carré arrondi (plein cadre pour la variante maskable)
    if marge:
        d.rectangle([0, 0, taille, taille], fill=BG)
        echelle = 0.70
    else:
        d.rounded_rectangle([0, 0, taille - 1, taille - 1], radius=int(taille * 112 / 512), fill=BG)
        echelle = 1.0

    k = taille / 512 * echelle
    cx = cy = taille / 2

    def p(v):  # coordonnée du viewBox 512 -> pixels
        return (v - 256) * k + cx

    r = 150 * k
    w = max(2, int(26 * k))

    # piste de l'anneau
    d.ellipse([cx - r, cy - r, cx + r, cy + r], outline=TRACK, width=w)
    # arc bleu : 75 % du tour, départ en haut
    d.arc([cx - r, cy - r, cx + r, cy + r], start=-90, end=180, fill=BLUE, width=w)

    # trace de pouls
    pts = [(p(134), p(268)), (p(190), p(268)), (p(214), p(212)),
           (p(248), p(328)), (p(276), p(268)), (p(340), p(268))]
    d.line(pts, fill=WHITE, width=max(2, int(24 * k)), joint="curve")

    # point de suivi
    dr = 15 * k
    d.ellipse([p(340) - dr, p(268) - dr, p(340) + dr, p(268) + dr], fill=BLUE)
    return img


for nom, taille, marge in [
    ("icon-192.png", 192, False),
    ("icon-512.png", 512, False),
    ("icon-maskable-512.png", 512, True),
]:
    img = dessine(S, marge).resize((taille, taille), Image.LANCZOS)
    img.save(f"/home/hermes/workspace/vital/app/static/{nom}", "PNG", optimize=True)
    print(f"  {nom} : {taille}x{taille}")
