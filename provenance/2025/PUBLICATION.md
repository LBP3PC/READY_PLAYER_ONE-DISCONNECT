# Pack REC BLUE 2025 — empreintes publiques

**Date :** 2026-11-29
**Tags :** `pack-2025-2026-11-29.1` (révision 2, ce document) et `pack-2025-2026-11-29` (révision 1, inchangé)
**Fichiers de référence :** `SHA256SUMS` (ce dossier), joint à la release.

**Révision 2 — documentation.** Les empreintes des deux binaires et de l'archive sont
données en entier ; les fichiers servis et leurs empreintes sont inchangés. Le tag
`pack-2025-2026-11-29` fige la révision 1 de ce document.

Cette release est publiée **hors de recblue.net**, dans ce dépôt GitHub. Elle couvre les
**quatre fichiers encore servis** par le site. Les binaires ne sont plus hébergés ici : ils
se prennent dans la release upstream, dont les empreintes sont rappelées plus bas.

## Empreintes des quatre fichiers servis

| Fichier | Taille | SHA-256 |
|---|---:|---|
| `README.md` | 4 334 | `6576b55b3321f6d877b49713b9183e8f4b4baa0d6ab863706c62fcf09613cef6` |
| `2025patch.ini` | 2 239 | `10967faa585b0e5102f18dafc17ceac3cd902fe50a11ae99f58ea924c1f06e6c` |
| `RecRoomScreen.bat` | 1 747 | `8c7d41a438110b55034cf8750dee82b1a5273f073025a0b73e7147ded5e7fbc4` |
| `RecRoomVR.bat` | 1 725 | `f70463ffe284e0623198baf018ebb20bac564636a513f6693b46cbd57c04bf06` |

## Provenance upstream — tag `v0.0.8`

- Dépôt : [`recflare/patch-2025`](https://github.com/recflare/patch-2025), **tag [`v0.0.8`](https://github.com/recflare/patch-2025/releases/tag/v0.0.8)**.
- Archive `2025Patch-v0.0.8-x64.zip` : SHA-256 `6d43e3a14650f6b1fa3654a0f7350057174a0e0da77979ff10e71657338e133b`.
- `2025Patch.dll` : SHA-256 `b7152e62174a3647a1130b2225ba516ec28e1fb7f6d5e1a288a8d5108ff58821`.
- `Injector.exe` : SHA-256 `0e22b335eb0efae81a3040a04244ce0f423fbf4bd498bc9758ae388ebae9d19c`.
- Les deux binaires sont **bit pour bit** ceux de `v0.0.8` ; les deux lanceurs sont
  identiques à ceux de `v0.0.8` (CRLF ; `raw.githubusercontent.com` les sert en LF, d'où un
  hash différent sur le blob Git).
- **Seul `2025patch.ini` diffère** de `v0.0.8`, sur **deux lignes** : `ApiHost=ns.recblue.net`
  et une ligne de commentaire, sans effet fonctionnel. `README.md` est propre à ce dépôt.

## Vérifier

Dans le dossier qui contient les quatre fichiers et `SHA256SUMS` :

```bash
sha256sum -c SHA256SUMS
```

Sous Windows, sans `sha256sum` :

```powershell
Get-FileHash .\README.md, .\2025patch.ini, .\RecRoomScreen.bat, .\RecRoomVR.bat -Algorithm SHA256
```

Toute différence doit être traitée comme une alerte : ne pas lancer le pack, comparer avec
le site, et signaler l'écart.

## Règle de mise à jour

Toute modification d'un fichier servi (y compris `2025patch.ini` ou `README.md`) impose,
**dans le même mouvement** : nouveaux `SHA256SUMS`, nouveau tag/release daté, mise à jour de
`rec-blue-pack-2025.json`. Sinon la référence externe devient périmée et ne détecte plus rien.

---

## Corps de release prêt à coller

~~~markdown
**Pack REC BLUE 2025 — empreintes SHA-256 du 2026-11-29**

**Révision 2 — documentation.** Empreintes des binaires et de l'archive données en
entier ; fichiers et empreintes inchangés. Révision 1 conservée au tag
`pack-2025-2026-11-29`.

Empreintes publiées ici pour être vérifiables **en dehors de recblue.net**. Si un fichier
téléchargé depuis le site n'a pas l'empreinte ci-dessous, ne le lance pas.

| Fichier | Taille | SHA-256 |
|---|---:|---|
| `README.md` | 4 334 | `6576b55b3321f6d877b49713b9183e8f4b4baa0d6ab863706c62fcf09613cef6` |
| `2025patch.ini` | 2 239 | `10967faa585b0e5102f18dafc17ceac3cd902fe50a11ae99f58ea924c1f06e6c` |
| `RecRoomScreen.bat` | 1 747 | `8c7d41a438110b55034cf8750dee82b1a5273f073025a0b73e7147ded5e7fbc4` |
| `RecRoomVR.bat` | 1 725 | `f70463ffe284e0623198baf018ebb20bac564636a513f6693b46cbd57c04bf06` |

Le fichier `SHA256SUMS` joint à cette release contient les mêmes valeurs, au format
`sha256sum -c`.

**Provenance.** Référence upstream : [`recflare/patch-2025` v0.0.8](https://github.com/recflare/patch-2025/releases/tag/v0.0.8).

- Archive `2025Patch-v0.0.8-x64.zip` : SHA-256 `6d43e3a14650f6b1fa3654a0f7350057174a0e0da77979ff10e71657338e133b`
- `2025Patch.dll` : SHA-256 `b7152e62174a3647a1130b2225ba516ec28e1fb7f6d5e1a288a8d5108ff58821`
- `Injector.exe` : SHA-256 `0e22b335eb0efae81a3040a04244ce0f423fbf4bd498bc9758ae388ebae9d19c`

Les deux binaires sont bit pour bit ceux de cette release, tout comme les deux lanceurs.
Seul `2025patch.ini` diffère, sur deux lignes (`ApiHost=ns.recblue.net` et un commentaire).
`README.md` est propre à ce dépôt.

**Vérifier.** `sha256sum -c SHA256SUMS` dans le dossier téléchargé, ou sous Windows :

```powershell
Get-FileHash .\README.md, .\2025patch.ini, .\RecRoomScreen.bat, .\RecRoomVR.bat -Algorithm SHA256
```

**Portée.** Ces empreintes prouvent l'identité des fichiers, pas leur innocuité. Le pack
n'est pas signé et il contourne les contrôles d'intégrité du client (`Referee`,
`CheatMgr`, `ImgSig`, `DUID`), ce qui contrevient aux conditions d'utilisation de
Rec Room. Le trafic API du jeu passe par `ns.recblue.net`.
~~~
