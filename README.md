# Fredonne, ça note

PWA mobile : tu fredonnes, l'app détecte les notes en direct, te fait réécouter la mélodie avec un petit instrument et exporte un fichier `.mid`.

## Fonctions

- **Détection temps réel** dans un AudioWorklet : passe-bas biquad 4e ordre, décimation 48k vers 24k, fenêtre 1024 / hop 256 (~10,7 ms), McLeod Pitch Method (NSDF, seuil relatif k = 0.9, interpolation parabolique). Précision < 5 cents de 70 à 1000 Hz, ~30x plus rapide que le temps réel en Node.
- **Segmentation en notes** : voisement (clarté NSDF + énergie), médiane glissante 5 trames, attaque confirmée sur 30 ms, tolérance aux trous de 50 ms, changement de note sur déviation soutenue de 60 ms (robuste au vibrato ±50 cents), ré-articulation sur creux d'énergie ("ta ta ta"), repli des sauts d'octave transitoires.
- **Arrangement non destructif** : tonalité (Krumhansl-Kessler), calage sur gamme (majeur, mineur, dorien, pentas, blues), transposition, tempo estimé, quantification (noire, croche, triolet, double croche), correction et suppression de notes au doigt.
- **Préécoute** : piano (additif inharmonique), synthé (2 dents de scie + filtre), corde Karplus-Strong, ondes sinus / triangle / carrée / dent de scie, avec ta voix en fond pour comparer.
- **Export** : téléchargement `.mid` (SMF format 0), partage natif (feuille de partage iOS / Android), Google Drive en option.
- **Hors ligne** : service worker, prises et voix sauvegardées en IndexedDB sur l'appareil.

## Lancer en local

```sh
npx serve public        # le micro marche sur http://localhost
npm test                # moteur : détecteur, segmentation, tonalité, MIDI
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
public/js/pitch-worklet.js  détecteur MPM (AudioWorklet)
public/js/notes.js          segmentation, tonalité, gammes, tempo, quantification
public/js/midi.js           écriture / lecture SMF
public/js/synth.js          instruments de préécoute
public/js/drive.js          Google Identity Services + Drive API
public/js/app.js            interface
docker/                     nginx + génération de config.js
```
