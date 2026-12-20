// Reads a project's Blender film through the shared film module bound to the project's film owner.
export * from '../../film/film.js';
import { readBlenderFilm as readFilm } from '../../film/film.js';
import { musicVideoFilmOwner } from './owner.js';
export const readBlenderFilm = (project) => readFilm(musicVideoFilmOwner(project.id));
