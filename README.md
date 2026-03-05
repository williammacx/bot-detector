<!--Include on webpage to implement:
// <script src="/path/to/botdetector.js"></script>
<script>
  function canSubmit() {
    const res = BotDetector.getResult(true);
    return !(res.score >= 70 && res.confidence !== "low");
  }
</script>
