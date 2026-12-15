# Fredonne, ça note

PWA mobile : tu fredonnes, l'app détecte les notes en direct, te fait réécouter la mélodie avec un petit instrument et exporte un fichier `.mid`.

## Fonctions

- **Affichage en direct** : AudioWorklet (passe-bas, décimation 48k vers 24k, McLeod Pitch Method) avec porte adaptative sur le bruit de fond. Le même flux PCM alimente l'analyse v2.
- **Analyse v2 (fin de prise)** :
  - pYIN probabiliste (Mauch et Dixon 2014) : YIN par FFT, 100 seuils pondérés par une loi bêta, plusieurs candidats par trame, Viterbi sur la hauteur et le voisement. Passe-haut 70 Hz, plancher de bruit mesuré au décompte ou estimé, porte douce à +10 dB.
  - HMM de notes de Tony / pYIN (attaque, stable, silence, 3 hauteurs par demi-ton), attaques SuperFlux, séparation des notes répétées sur creux d'énergie (« mm-mm », « da da »), durée minimale 60 ms, hauteur = médiane de la partie stable.
  - Auto-tune : accordage global (moyenne circulaire), suivi de dérive, tonalité Krumhansl-Kessler, aimantation Viterbi vers la gamme avec probabilité des intervalles, force réglable de 0 à 100 %.
  - Tempo et grille : boucle à verrouillage de phase + quantification bayésienne (coût de timing + complexité de position), a priori log-gaussien sur le tempo. Avec le métronome (décompte d'une mesure), tempo connu et latence micro/haut-parleur estimée.
- **Arrangement non destructif** : auto-tune, tonalité et gamme, transposition, tempo (Auto, ×2, ÷2), grille auto, libre ou fixe (noire, croche, triolet, double croche), correction et suppression de notes au doigt. Les prises v1 sont réarrangées par la chaîne v2.
- **Préécoute** : piano (additif inharmonique), synthé, corde Karplus-Strong, ondes simples, avec ta voix en fond.
- **Export** : `.mid` (SMF format 0), audio de la prise en `.wav`, partage natif, Google Drive en option. **Import** d'un fichier audio (resamplé à 24 kHz puis analysé).
- **Hors ligne** : service worker, prises et voix sauvegardées en IndexedDB sur l'appareil.

## Banc d'essai

`node test/bench.mjs` (ajouter `--hard` pour réverbération, justesse de ±22 cents par note et timing plus libre) : fredonnements synthétiques avec vibrato, glissés, faux accordage de 35 cents, dérive, consonnes, bruit rose + secteur 60 Hz + chocs à 20, 10 et 5 dB. Mesures : notes justes (attaque à 50 ms et bonne hauteur, à une transposition d'un demi-ton près), tempo à 4 %, rythme.

| Conditions | v1 notes justes | v2 notes justes | v2 tempo | v2 rythme |
| --- | --- | --- | --- | --- |
| Standard, propre à 5 dB | 78 à 91 % | 99 à 100 % | 100 % | 98 à 100 % |
| Difficile (`--hard`), propre à 5 dB | 65 à 76 % | 98 à 100 % | 100 % | 96 à 97 % |

Données synthétiques : à confirmer sur de vraies prises (export `.wav` puis import).

## Lancer en local

```sh
npx serve public        # le micro marche sur http://localhost
npm test                # moteur v1 et chaîne v2 (pYIN, notes, auto-tune, tempo, WAV)
node test/bench.mjs     # banc d'essai v1 / v2
npm install && npm run test:e2e   # parcours complet simulé (jsdom)
```

Le micro exige HTTPS hors de `localhost`.

## Déploiement (Dokploy)

Application de type Dockerfile, port 80. Le conteneur nginx sert `public/` et répond `ok` sur `/healthz`.

Variable d'environnement facultative :

| Variable | Rôle |
| --- | --- |
| `GOOGLE_CLIENT_ID` | Identifiant client OAuth Google. Vide : le bouton Drive n'apparaît pas. |

### Activer Google Drive (plus tard)

1. Google Cloud Console : créer un projet, activer **Google Drive API**.
2. Écran de consentement OAuth : type externe, portée `https://www.googleapis.com/auth/drive.file`, ajouter ton compte en utilisateur test.
3. Identifiants : **ID client OAuth**, type *Application Web*, origine JavaScript autorisée `https://fredonne.sonomusa.tech` (aucune URI de redirection nécessaire).
4. Mettre l'ID dans `GOOGLE_CLIENT_ID` sur Dokploy et redéployer. Les fichiers vont dans le dossier `Fredonne` du Drive.

## Structure

```
public/js/pitch-worklet.js  détecteur MPM temps réel (AudioWorklet), fournit le PCM
public/js/notes.js          segmentation en direct (v1), gammes, noms de notes
public/js/fft.js            FFT radix 2
public/js/pyin.js           pYIN : candidats YIN, flux spectral, Viterbi hauteur et voisement
public/js/transcribe.js     HMM de notes, attaques, notes répétées
public/js/autotune.js       accordage, dérive, tonalité, aimantation
public/js/rhythm.js         tempo, latence du métronome, quantification
public/js/pipeline.js       chaîne complète et arrangement
public/js/wav.js            export WAV
public/js/midi.js           écriture / lecture SMF
public/js/synth.js          instruments de préécoute
public/js/drive.js          Google Identity Services + Drive API
public/js/app.js            interface
docker/                     nginx + génération de config.js
```

## v3 (branche Rust) : moteur Rust / WebAssembly

- `engine/` : moteur en Rust sans dépendance (FFT, pYIN, HMM de notes, nettoyage des attaques, auto-tune, tempo, quantification), compilé en `public/wasm/fredonne_engine.wasm` (`./scripts/build-wasm.sh`, cible `wasm32-unknown-unknown`).
- `public/js/engine.js` : façade chargée par l'app ; repli automatique sur le moteur JS v2 si le module ne se charge pas.
- Nettoyage des attaques : creux d'énergie + changement de hauteur rouvre une note ; un fragment court collé à la note suivante (sans creux ni nouvelle attaque, à moins de 4 demi-tons, court devant la durée typique des notes) est absorbé ; la hauteur vient de la partie stable ; idem pour les chutes de fin.
- Rythme : hypothèses de grille classées (`tempoCandidates`) et requantification réglable (force, tolérance, swing, phase, temps fort).
- Banc : `node test/bench3.mjs [--prenote=0.6] [--hard]` compare JS v2, Rust sans nettoyage, Rust avec nettoyage.
