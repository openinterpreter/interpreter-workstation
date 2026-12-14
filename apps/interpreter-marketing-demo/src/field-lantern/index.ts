/// <reference types="vite/client" />
import { registerLanternBundle } from '../../../../src/demo/fieldLantern';
import study from './study.html?raw';
import model from './model.html?raw';
import play from './play.html?raw';

registerLanternBundle({ 'study.html': study, 'model.html': model, 'play.html': play });
