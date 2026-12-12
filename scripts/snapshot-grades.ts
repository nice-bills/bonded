/** Copy the public grade view (counts, letters, fees, cost; never case text) to public/grades.json, so the deployed site can show grades without data/. */
import { writeFileSync } from "node:fs";
import { publicGrades } from "../src/grade";

const g = publicGrades(20);
writeFileSync(new URL("../public/grades.json", import.meta.url), JSON.stringify(g, null, 1) + "\n");
console.log(`wrote public/grades.json: ${g.grades.length} grades`);
