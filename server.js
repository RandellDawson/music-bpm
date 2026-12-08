import { app } from "./app.js";

const PORT = process.env.PORT || 3000;
app.listen(PORT, "127.0.0.1", function () {
  console.log(`Server running at http://localhost:${this.address().port}`);
});
