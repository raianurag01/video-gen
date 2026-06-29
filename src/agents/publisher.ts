export interface PublishMetadata {
  title: string;
  description: string;
  tags: string[];
  firstCommentHook: string;
}

type Platform = "youtube" | "instagram" | "x";

export class PublisherAgent {
  generateMetadata(topic: string, researchData: string, platform: Platform): PublishMetadata {
    const slug = topic.trim();
    const words = slug.split(/\s+/).filter(Boolean);
    const keywordSample = words.slice(0, 6).join(", ");

    switch (platform) {
      case "youtube": {
        const title = `${slug} — Full Breakdown (${new Date().getFullYear()})`;
        return {
          title,
          description: [
            `In this video, we take a deep dive into ${slug}.`,
            `You'll learn everything you need to know about ${keywordSample} and why it matters in today's landscape.`,
            researchData ? researchData.slice(0, 300).replace(/\n/g, " ") + "…" : "",
            "",
            "📌 CHAPTERS",
            "0:00 Introduction",
            "0:30 Background",
            "1:30 Key Insights",
            "3:00 Final Thoughts",
            "",
            `🔔 Subscribe for more breakdowns on ${words[0] ?? "tech"}.`,
            "",
            `#${words.join("")} #${words[0] ?? "tech"} #explained #deepdive #${new Date().getFullYear()}`,
          ].join("\n"),
          tags: [
            ...words.map(w => w.toLowerCase()),
            "explained", "tutorial", "breakdown", "guide",
            String(new Date().getFullYear()),
          ],
          firstCommentHook:
            `🧵 FULL NOTES on ${slug}: drop a comment if you want a follow-up video on any section!`,
        };
      }

      case "instagram": {
        const hashtagWords = words.map(w => `#${w.toLowerCase().replace(/\W/g, "")}`);
        const extraTags = ["#reels", "#shorts", "#learnontiktok", "#fyp", "#viral",
          "#tech", "#ai", "#innovation", "#deepdive", "#knowledge"];
        return {
          title: slug,
          description: [
            `✨ ${slug}`,
            "",
            `Everything you need to know — in under 60 seconds. 👇`,
            "",
            [...hashtagWords, ...extraTags].join(" "),
          ].join("\n"),
          tags: [...hashtagWords.map(h => h.slice(1)), ...extraTags.map(h => h.slice(1))],
          firstCommentHook:
            `Save this for later 🔖 and follow for daily breakdowns on ${words[0] ?? "tech"} & more!`,
        };
      }

      case "x":
      default: {
        const hook = `${slug} explained in one thread 🧵👇`;
        return {
          title: slug,
          description: hook,
          tags: words.map(w => `#${w.toLowerCase().replace(/\W/g, "")}`),
          firstCommentHook: `RT if you found this useful. More threads like this every week — follow to stay ahead.`,
        };
      }
    }
  }
}
